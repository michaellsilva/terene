import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as cheerio from "cheerio";
import { z } from "zod";
import documentFields from "#infra/document-fields.js";
import { ServiceError, SourceError, SourceLimitError } from "#infra/errors.js";

// Read-only client for the external system that holds the contracts. This repository is public, so the
// address and the account come from the environment (.env.local on the developer's machine) and the
// details of the queries (paths, parameters and field names) come from a profile file outside git.
// The client knows a closed list of calls: sign in, the contract list, the list of signature requests,
// the detail of one request, the chat history of one contract and, for the audit, the registration of a
// contract's client (the search for the person, the registration and the list of attachments). It
// refuses any other path. Both lists can also be searched by a contract's code, to read that one again
// on its own. Both lists are read city by city, for the cities of SOURCE_CITIES.

const REQUEST_TIMEOUT_MS = 60_000;
const NETWORK_ATTEMPTS = 3;
// The source's own screen waits this long for a request to be signed: a write is never cut short
// before it, since a write cut short may still go through
const WRITE_TIMEOUT_MS = 180_000;
const RETRY_DELAY_MS = 1_000;
const SESSION_LOST = Symbol("session lost");
const SESSION_STATUSES = [301, 302, 303, 401, 403];
// A runaway list (a total that keeps growing) stops here
const MAX_SIGNATURE_PAGES = 500;
// The pause between the end of one request and the start of the next, whatever job sends them: the
// worker sends one request at a time, so a long run weighs on the system like one person using it.
// SOURCE_PAUSE_MS changes it.
const DEFAULT_PAUSE_MS = 5_000;
// The request on its way, which the next one waits for (paced), and when the last one ended
let line = Promise.resolve();
let lastEndedAt = 0;
// The panic button of the status page (models/worker-pause.js): while the worker is stopped, no request
// leaves here. The worker sets it from what the page says (halt).
let halted = false;
// The daily limits (models/source-limit.js): (kind) => whether a request of that kind may still go
// today. The worker hands it over (limit); without it there is no limit.
let withinLimit = null;
const LIMIT_REFUSALS = {
  signature_detail: {
    message:
      "Acabou o limite do dia de consultas de assinatura ao sistema de origem.",
    action:
      "O Terene volta a consultar as assinaturas amanhã; até lá fica o que foi lido por último.",
  },
  registration: {
    message:
      "Acabou o limite do dia de consultas de cadastro ao sistema de origem.",
    action:
      "O Terene volta a consultar os cadastros amanhã; até lá fica o que foi lido por último.",
  },
};
// What this process asked of the source system, by kind, since the worker last logged it (takeUsage)
let usage = emptyUsage();
// A correction request's description past this length is cut: a request says what to fix in a line or two
const DESCRIPTION_MAX_LENGTH = 300;

const REQUIRED_SETTINGS = [
  "SOURCE_URL",
  "SOURCE_LOGIN",
  "SOURCE_PASSWORD",
  "SOURCE_PROFILE",
  "SOURCE_CITIES",
];
// "10,20:7+8": the cities' codes, and after ":" the codes of the only developments read from that city
const CITY_ENTRY = /^([\w-]+)(?::([\w-]+(?:\+[\w-]+)*))?$/;
// "10:2026-12-01,20:2026-11-24" (SOURCE_LAUNCH_DATES, optional): the day each city's launch began, where
// the reports start. A setting apart from SOURCE_CITIES, so a worker that does not know it reads as before.
const LAUNCH_ENTRY = /^([\w-]+):(\d{4}-\d{2}-\d{2})$/;

const fieldPath = z.string().min(1);
// A field of the registration that cannot be blank, with the name the screen gives it. A value in
// blankValues ("0" for a code that means "none") counts as blank too.
const markedField = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  field: z.string().min(1),
  blankValues: z.array(z.string()).default([]),
});
const MARITAL_STATUSES = [
  "single",
  "married",
  "stable_union",
  "divorced",
  "separated",
  "widowed",
];
const COUPLE_STATUSES = new Set(["married", "stable_union"]);
const ATTACHMENT_KINDS = [
  "identity",
  "tax_id",
  "address_proof",
  "birth_certificate",
  "marriage_certificate",
  "annotation",
  "spouse_identity",
  "company",
  "other",
];
// A field compared with what the attached documents say (infra/document-fields.js): where it is in the
// registration, what it is and the kinds of page that show it
const comparedField = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  field: z.string().min(1),
  type: z.enum(documentFields.types),
  kinds: z.array(z.enum(ATTACHMENT_KINDS)).min(1),
});
// A registration has a handful of linked people; more than this is not a couple's, nor a company's
// representatives
// A field that a document of the person may show, in blank or filled in another way: "reads" is what the
// model with vision reads of a document (infra/vision.js) and "kinds" the types of attachment the
// document may be filed under. "into" is the value of the save's body (writes.registration) the field
// is: without it the field is told, and never written. A date goes as YYYY-MM-DD, or in the "shape"
// given.
const DATE_SHAPE = /^(?:DD|MM|YYYY)(?:[/.-](?:DD|MM|YYYY)){2}$/;
const dateShape = z.string().regex(DATE_SHAPE);
const filledField = markedField.extend({
  reads: z.enum(documentFields.fills),
  kinds: z.array(z.enum(ATTACHMENT_KINDS)).min(1),
  into: z.string().min(1).optional(),
  shape: dateShape.optional(),
});
const MAX_LINKED = 2;
// The attachments of one registration shown to the model to read what they print about a person
const MAX_FILES_FILLED = 6;
// The people linked to a registration that a save writes back with it
const MAX_LINKED_SAVED = 4;
// The attachments of a person that are read, when what is missing cannot be told by their types: more
// files than this, or a file larger than this, and the reading is not complete
const MAX_FILES_READ = 12;
const MAX_FILE_BYTES = 15 * 1024 * 1024;
// The largest file the source takes in a chat message
const MAX_CHAT_FILE_BYTES = 10 * 1024 * 1024;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const bodyFormat = z.enum(["form", "json"]).default("form");
const selector = z.string().min(1);
// A write that answers JSON: "success" is true when it worked; "message" and "failures" say why not
const writeCall = z.object({
  path: z.string().startsWith("/"),
  body: z.record(z.string(), z.unknown()),
  bodyFormat,
  success: fieldPath,
  // What "success" holds when it worked, where that is not `true` (a code 0, for one)
  successValue: z.union([z.boolean(), z.number(), z.string()]).optional(),
  message: fieldPath,
  failures: fieldPath.optional(),
});
// A registration is saved whole, so the body of the save is made again from the registration as it was
// just read, one value at a time. A value is { value }, the same in every save; { from }, a field of the
// registration, as it is or with its digits alone or in capitals ("as"), with a date in another shape
// ("date": the shape kept and the shape sent, written with DD, MM and YYYY), a code turned into the word
// sent ("map") and what goes when there is nothing ("or"); { each, item }, one item for each of a list
// of the registration; { list }, items made of the registration itself; { linked }, one item for each
// person linked to the registration, made of that person's own registration; or { link }, a field of the
// line that links that person. The body has to be the one the form of the source system sends, so a
// field also says what the form does with nothing: "blank" are the values that count as nothing (a code
// 0, for one) and "omit" leaves the value out of the body when there is nothing. And "of": "holder", in
// a field or a list of a person linked, takes it from the registration being saved, where the form sends
// the client's own with each person linked.
const savedValue = z.lazy(() =>
  z.union([
    z
      .object({ value: z.union([z.string(), z.number(), z.boolean()]) })
      .strict(),
    z
      .object({
        from: fieldPath,
        of: z.literal("holder").optional(),
        as: z.enum(["digits", "upper"]).optional(),
        date: z.tuple([dateShape, dateShape]).optional(),
        map: z.record(z.string(), z.string()).optional(),
        or: z.union([z.string(), z.number()]).optional(),
        blank: z.array(z.string()).min(1).optional(),
        omit: z.literal(true).optional(),
      })
      .strict(),
    z
      .object({
        each: fieldPath,
        of: z.literal("holder").optional(),
        item: savedBody,
      })
      .strict(),
    z.object({ list: z.array(savedBody).min(1) }).strict(),
    z.object({ linked: savedBody }).strict(),
    z.object({ link: fieldPath }).strict(),
  ]),
);
const savedBody = z.lazy(() => z.record(z.string(), savedValue));
// A read made for a write: a path with its body
const readCall = z.object({
  path: z.string().startsWith("/"),
  body: z.record(z.string(), z.unknown()),
  bodyFormat,
});
// A code of the form of a review, as the source system has it: of a tab, of a field or of a verdict.
// And a place in that form, with the words its correction request shows.
const formCode = z.union([z.number(), z.string().min(1)]);
const formPlace = z.object({
  tab: formCode,
  field: formCode,
  label: z.string().min(1),
});
const pattern = z
  .string()
  .min(1)
  .refine((value) => {
    try {
      new RegExp(value);
      return true;
    } catch {
      return false;
    }
  }, "Expressão regular inválida");

const profileSchema = z.object({
  // Time zone of the dates the system sends without an offset
  timeZone: z.string().min(1),
  headers: z.record(z.string(), z.string()).default({}),
  signIn: z.object({
    path: z.string().startsWith("/"),
    userField: z.string().min(1),
    passwordField: z.string().min(1),
    passwordDigest: z.enum(["md5", "none"]),
    sessionCookie: z.string().min(1),
    // What the system answers when it refuses the account
    rejectedBody: z.string(),
  }),
  contractList: z.object({
    path: z.string().startsWith("/"),
    // Request body: "{city}", "{page}", "{pageSize}" and "{search}" are filled in for each page
    body: z.record(z.string(), z.unknown()),
    pageSize: z.number().int().positive(),
    success: fieldPath,
    items: fieldPath,
    totalPages: fieldPath,
    totalRecords: fieldPath,
    fields: z.object({
      code: fieldPath,
      development: fieldPath,
      identifier: fieldPath,
      clientName: fieldPath,
      seller: fieldPath,
      broker: fieldPath,
      reviewer: fieldPath,
      // The attendant's code, which counts the contracts of each one when two have the same name
      reviewerCode: fieldPath.optional(),
      sentAt: fieldPath,
      status: fieldPath,
      // Since when the contract is in its status, when the list says it: the time of the approval of an
      // approved one
      statusSince: fieldPath.optional(),
      // The city's name and the development's code, to keep only the developments of SOURCE_CITIES
      cityName: fieldPath,
      developmentCode: fieldPath,
    }),
    // The system's status code ("none" when the contract has no review yet) to the app's status
    statuses: z.record(z.string(), z.string()),
    // What to put in "{search}" for the list to bring only the contracts of a status, by the app's
    // status: the label the system's own screen shows. Without it, one status cannot be read on its own.
    statusSearch: z.record(z.string(), z.string().min(1)).optional(),
  }),
  // The contracts with their signature requests, a page at a time: "{city}", "{start}" (rows to skip)
  // and "{pageSize}" are filled in for each page
  signatureList: z
    .object({
      path: z.string().startsWith("/"),
      body: z.record(z.string(), z.unknown()),
      bodyFormat,
      pageSize: z.number().int().positive(),
      items: fieldPath,
      totalRecords: fieldPath,
      fields: z.object({ code: fieldPath, requests: fieldPath }),
      requestFields: z.object({ code: fieldPath, status: fieldPath }),
      // The system's label of a request to the app's
      requestStatuses: z.record(
        z.string(),
        z.enum(["open", "finished", "cancelled"]),
      ),
      // Whether each contract was sent to the ERP: where its integrations are listed and, in each one,
      // its status. The ones whose status is in "void" (deleted, cancelled) do not count.
      // "beforeReview", when given, is false for a contract the source only sends once its review is
      // approved.
      integrations: z
        .object({
          items: fieldPath,
          status: fieldPath,
          void: z.array(z.union([z.number(), z.string()])),
          beforeReview: fieldPath.optional(),
        })
        .optional(),
    })
    .optional(),
  // One request, signer by signer: "{request}" is filled in with the request's code. The answer is a
  // page, read with CSS selectors.
  signatureDetail: z
    .object({
      path: z.string().startsWith("/"),
      body: z.record(z.string(), z.unknown()),
      bodyFormat,
      // An element only the detail has: without it the answer is the sign-in page
      page: selector,
      // Each signer, and inside it the signer's group and the status of the signature
      signers: selector,
      group: selector,
      status: selector,
      // The group's text, in capitals and without accents, to the signer's side; the first match wins
      roles: z
        .array(
          z.object({
            role: z.enum(["broker", "buyer", "company"]),
            pattern,
          }),
        )
        .min(1),
      // The status text, in capitals and without accents, to the app's
      statuses: z.record(
        z.string(),
        z.enum(["signed", "waiting", "not_found"]),
      ),
    })
    .optional(),
  // The chat history of one contract, read without marking anything as read: "{contract}" is filled in
  // with the contract's code. Only the correction requests, their status changes and the automatic
  // reviewer's state messages leave the answer, with who sent each message and when; the text of the
  // conversation stays behind.
  chatHistory: z
    .object({
      path: z.string().startsWith("/"),
      query: z.record(z.string(), z.string()),
      success: fieldPath,
      items: fieldPath,
      fields: z.object({
        code: fieldPath,
        type: fieldPath,
        senderProfile: fieldPath,
        senderName: fieldPath,
        sentAt: fieldPath,
        text: fieldPath,
        // An object, or a JSON text with one
        data: fieldPath,
      }),
      // The system's message type to the app's
      types: z.record(
        z.string(),
        z.enum(["text", "request", "request_status"]),
      ),
      // The sender's profile code to the app's
      senders: z.record(z.string(), z.enum(["reviewer", "admin", "broker"])),
      // The sender's name of the automatic reviewer, which writes a whole round of requests at once
      automaticSender: pattern,
      // Of a correction request the field leaves, and the description the reviewer wrote, without
      // e-mails and numbers (see maskPersonalData)
      request: z.object({
        field: fieldPath,
        description: fieldPath.optional(),
      }),
      requestStatus: z.object({ request: fieldPath, status: fieldPath }),
      requestStatuses: z.record(
        z.string(),
        z.enum(["open", "in_progress", "resolved", "cancelled"]),
      ),
      // The automatic reviewer writes its state as lists under fixed headers. Each line is compared in
      // capitals and without accents: a header starts a list, an item line adds to it, any other line
      // ends it. Of the signature list only the signer's role is kept, never the name.
      automaticState: z.object({
        sections: z
          .array(
            z.object({
              kind: z.enum(["missing", "fix", "signature"]),
              header: pattern,
            }),
          )
          .min(1),
        // One group: the item's text
        item: pattern,
        // The message says nothing is missing
        clear: pattern,
        signers: z.array(
          z.object({ role: z.enum(["broker", "buyer"]), pattern }),
        ),
      }),
    })
    .optional(),
  // The registration of the client of a contract, for the audit. The person is found by the client's
  // name ("{name}") among the clients of the contract's seller ("{seller}"), then among everyone's, and
  // read by the document the search gives ("{document}"), which never leaves this file. Of the
  // registration only marks leave: which required field is blank, how many reference contacts there are,
  // which document is not attached, which field a document does not bear out. No value of any field
  // leaves.
  registration: z
    .object({
      search: z.object({
        path: z.string().startsWith("/"),
        query: z.record(z.string(), z.string()),
        items: fieldPath,
        fields: z.object({ name: fieldPath, document: fieldPath }),
      }),
      detail: z.object({
        path: z.string().startsWith("/"),
        body: z.record(z.string(), z.unknown()),
        bodyFormat,
        // Where the person is in the answer: the answer itself when left out
        root: fieldPath.optional(),
        // A company has a form of its own: the field that tells it from a person and its values for a
        // company, what cannot be blank in it, the kinds of the linked people (linked) who represent
        // it, whose own registration is read like a spouse's, and what it has to have attached, like
        // attachments.required. "inRepresentative" are the kinds that also count when they are in a
        // representative's own registration. "compare" are the company's own fields to set against the
        // documents; its representatives' are the ones of detail.compare. None of a person's rules
        // applies to a company.
        company: z
          .object({
            field: fieldPath,
            values: z.array(z.string()).min(1),
            required: z.array(markedField).default([]),
            representativeKinds: z.array(z.string()).default([]),
            attachments: z
              .array(
                z.object({
                  id: z.string().min(1),
                  label: z.string().min(1),
                  anyOf: z.array(z.enum(ATTACHMENT_KINDS)).min(1),
                  inRepresentative: z
                    .array(z.enum(ATTACHMENT_KINDS))
                    .default([]),
                }),
              )
              .min(1),
            compare: z.array(comparedField).optional(),
          })
          .optional(),
        required: z.array(markedField).min(1),
        maritalStatus: z
          .object({
            field: fieldPath,
            // The value, in capitals and without accents, to the app's status; the first match wins
            statuses: z
              .array(z.object({ status: z.enum(MARITAL_STATUSES), pattern }))
              .min(1),
            // What cannot be blank when the person is married or in a stable union
            coupleRequired: z.array(markedField).default([]),
          })
          .optional(),
        // The second address: blank, incomplete, or a copy of the first when every pair of sameAs
        // (second, first) has the same value. A field with a label is named when it is what lacks.
        secondAddress: z
          .object({
            fields: z
              .array(
                z.union([
                  fieldPath,
                  z.object({ label: z.string().min(1), field: fieldPath }),
                ]),
              )
              .min(1),
            sameAs: z.array(z.tuple([fieldPath, fieldPath])).default([]),
          })
          .optional(),
        // The phones: the ones of a reference type are reference contacts, and so are the others but
        // one, the client's own
        phones: z
          .object({
            items: fieldPath,
            type: fieldPath,
            referenceTypes: z.array(z.string()).min(1),
            minimumReferences: z.number().int().positive(),
          })
          .optional(),
        email: fieldPath.optional(),
        // The people linked to the registration. A spouse has a registration of their own, read too.
        linked: z
          .object({
            items: fieldPath,
            document: fieldPath,
            kind: fieldPath,
            spouseKinds: z.array(z.string()).min(1),
            spouseRequired: z.array(markedField).default([]),
          })
          .optional(),
        // What of a person's registration is set against the attached documents. With it the
        // attachments of every client are read, and not only of who has a document missing, until
        // every field is found in one of them.
        compare: z.array(comparedField).optional(),
        // What a document attached may fill in or correct: the fields of the client ("holder") and of
        // the spouse ("spouse") that a model with vision looks for in the person's own documents, to
        // tell the ones in blank that a document shows and the ones filled in that it prints another
        // way. "name" is the person's name and "taxpayer" the CPF, which tell whose a document is: one
        // that prints a CPF is of who has it, and one that prints none is of who has the name. The
        // name is a field like the others when a rule reads it ("reads": "name"), and what counts is
        // the marital status: the marriage certificate for who is married, the most recent identity
        // document for who is divorced. Only which field a document shows leaves, never what it
        // shows. Not for a company.
        fill: z
          .object({
            name: fieldPath,
            taxpayer: fieldPath.optional(),
            holder: z.array(filledField).default([]),
            spouse: z.array(filledField).default([]),
          })
          .optional(),
      }),
      attachments: z.object({
        path: z.string().startsWith("/"),
        body: z.record(z.string(), z.unknown()),
        bodyFormat,
        root: fieldPath.optional(),
        type: fieldPath,
        // The system's attachment type to the app's kind; a type left out is "other"
        kinds: z.record(z.string(), z.enum(ATTACHMENT_KINDS)),
        // Where the file of an attachment is, to read the documents when a required one is not
        // there by its type or a field is compared with them. A file is read from the system's own
        // host or from one of "hosts", and from nowhere else. Its address never leaves this file.
        file: z
          .object({
            url: fieldPath,
            hosts: z.array(z.string().min(1)).default([]),
            // Whether the server of the files tells when each one was sent, in the Last-Modified
            // header: with it the audit says if a file arrived after a reviewer's request
            lastModified: z.boolean().default(false),
          })
          .optional(),
        // Which document a page is, by the words read in it, written here in capitals and without
        // accents. A page is of the first kind with at least one of "anyOf" and, counting those and
        // the ones of "support", "minimum" of them.
        recognize: z
          .array(
            z.object({
              kind: z.enum(ATTACHMENT_KINDS),
              anyOf: z.array(z.string().min(1)).min(1),
              support: z.array(z.string().min(1)).default([]),
              minimum: z.number().int().positive().default(1),
            }),
          )
          .default([]),
        // What has to be attached: one attachment of any of the kinds, for the marital statuses of
        // "when" (everyone when left out). "inSpouse" are the kinds that also count when they are in
        // the spouse's own registration. People pick any type for any document, so a document is
        // only certainly missing when the person has no attachment to spare: each one is the
        // document of another of these rules.
        required: z
          .array(
            z.object({
              id: z.string().min(1),
              label: z.string().min(1),
              anyOf: z.array(z.enum(ATTACHMENT_KINDS)).min(1),
              when: z.array(z.enum(MARITAL_STATUSES)).optional(),
              inSpouse: z.array(z.enum(ATTACHMENT_KINDS)).default([]),
            }),
          )
          .default([]),
      }),
    })
    .optional(),
  // The notifications of the robot's account, newest first (the bell of the source system's header):
  // one read tells of every contract the account attends, so the review bot does not read the chat of
  // each one again and again (models/bot-attendance.js). A GET; "{size}" is how many are asked for.
  // Reading it marks nothing as read. Only the code, the kind, the contract and the time of each notice
  // leave the answer: the title and the summary, with people's names and the text of a message, are
  // dropped. "contract" names the parameter that holds the contract's code in the address of "context".
  notifications: z
    .object({
      path: z.string().startsWith("/"),
      query: z.record(z.string(), z.string()),
      size: z.number().int().positive().max(50),
      success: fieldPath,
      items: fieldPath,
      fields: z.object({
        code: fieldPath,
        kind: fieldPath,
        context: fieldPath,
        at: fieldPath,
      }),
      contract: z.string().min(1),
    })
    .optional(),
  // The changes a person asks for from a contract's menu (models/contract-action.js), with a list of
  // paths of their own that only these calls use. Off unless the worker has SOURCE_WRITES=on.
  // "{contract}" is filled in with the contract's code, "{document}" with the code of the document sent
  // to be signed, "{signers}" with the order of each signer the source marks, "{attendant}" with the
  // code of the attendant chosen and "{request}" with the code of the signature request.
  writes: z
    .object({
      // Approves the review of one contract. The answer is JSON: "success" is true when it worked;
      // "message" and "failures" say why it did not.
      approve: writeCall.optional(),
      // Approves it with its pendência, in the same shape
      approveWithPending: writeCall.optional(),
      // The review bot's own steps (models/bot-attendance.js), answered like the approvals: it takes a
      // contract awaiting review for the robot's account, gives it back to the queue, writes a message
      // in the contract's chat ("{text}") and sends the contract to the ERP. The contract's menu gives
      // back to the queue and sends to the ERP with the same calls.
      take: writeCall.optional(),
      release: writeCall.optional(),
      // "file", when given, is the field a file goes in, next to the ones of "body": with it the message
      // is sent as a form with a file.
      chatMessage: writeCall
        .extend({ file: z.string().min(1).optional() })
        .optional(),
      // "existed", when given, is a piece of the answer's message that says the contract was in the
      // ERP already, from an earlier send, and only its link was made now
      integrate: writeCall
        .extend({ existed: z.string().min(1).optional() })
        .optional(),
      // Writes in a client's registration what the documents attached show (registration.detail.fill):
      // the fields in blank, and the ones filled in another way. The save takes the whole registration:
      // "body" makes it again from what was just read, and only those fields change. "form" is the page
      // of the form, whose token ("pattern", with one group) the save sends back in a header.
      registration: z
        .object({
          form: z
            .object({
              path: z.string().startsWith("/"),
              token: z.object({ pattern, header: z.string().min(1) }),
            })
            .optional(),
          path: z.string().startsWith("/"),
          bodyFormat,
          body: savedBody,
          success: fieldPath,
          successValue: z
            .union([z.boolean(), z.number(), z.string()])
            .optional(),
          message: fieldPath,
          failures: fieldPath.optional(),
        })
        .optional(),
      // The bill of the broker's commission, once the contract is approved and in the ERP
      // (signatureList.integrations says where). Each of "sources" is one way to it, for the
      // integrations in the states of "status": "values" names what the calls take from the
      // integration ("{name}" in their bodies), "installments" lists what there is to pay and "issue"
      // makes the bill of one installment. "success" is something in the answer that is not empty when
      // it worked, "message" says why not.
      bill: z
        .object({
          sources: z
            .array(
              z.object({
                status: z.array(z.union([z.number(), z.string()])).min(1),
                values: z.record(z.string(), fieldPath),
                installments: readCall,
                issue: readCall.extend({
                  success: fieldPath,
                  message: fieldPath.optional(),
                }),
              }),
            )
            .min(1),
          // An installment, as "installments" lists it: its number, its type, the amount, the day it is
          // due and, once it has a bill, the bill's code. "values" names what else the calls take from
          // it. "commission" has the types of the commission: the others are left out. The bodies may
          // also have "{amount}", as "1.234,56".
          installment: z.object({
            number: fieldPath,
            type: fieldPath,
            amount: fieldPath,
            due: fieldPath,
            bill: fieldPath,
            values: z.record(z.string(), fieldPath).default({}),
          }),
          commission: z.array(z.string().min(1)).min(1),
          // The bill of an installment as a PDF, in base64
          file: readCall,
        })
        .optional(),
      // Gives a contract awaiting review to an attendant: the list of who may receive it (a read, JSON;
      // "attendant", when given, is true for the review team's attendants and the others are left out),
      // then the change, answered like the approvals
      assign: writeCall
        .extend({
          attendants: z.object({
            path: z.string().startsWith("/"),
            body: z.record(z.string(), z.unknown()),
            bodyFormat,
            items: fieldPath,
            fields: z.object({
              code: fieldPath,
              name: fieldPath,
              online: fieldPath.optional(),
              attendant: fieldPath.optional(),
            }),
          }),
          // How many contracts each person may have in review at once, for handing out the contracts
          // of a city (models/distribution.js): a read, JSON, with one row or more for each person.
          // "general" is the limit of whoever has none of their own; "teams" says where the person's
          // review teams are listed in the row and, in each item of that list, the team's name.
          limits: z
            .object({
              path: z.string().startsWith("/"),
              body: z.record(z.string(), z.unknown()),
              bodyFormat,
              general: fieldPath.optional(),
              items: fieldPath,
              fields: z.object({
                code: fieldPath,
                limit: fieldPath,
                teams: z
                  .object({ items: fieldPath, name: fieldPath })
                  .optional(),
              }),
            })
            .optional(),
        })
        .optional(),
      // Cancels a signature request. Any answer of HTTP 200 is taken, as the source's own screen does,
      // unless "success" says the whole answer it must be; the contract is read again to confirm.
      cancelSignature: z
        .object({
          path: z.string().startsWith("/"),
          body: z.record(z.string(), z.unknown()),
          bodyFormat,
          success: z.string().min(1).optional(),
        })
        .optional(),
      // Sends a contract's document to be signed, in three calls: the documents of the sale, the
      // signers the source marks for the one to sign, and the request
      collectSignature: z
        .object({
          // A GET with "{contract}" in the path. The answer is JSON, or JSON inside a JSON string.
          documents: z.object({
            path: z.string().startsWith("/"),
            items: fieldPath,
            fields: z.object({ code: fieldPath, signable: fieldPath }),
            // The sale's signature requests: with any, it is not sent again
            requests: fieldPath,
          }),
          // The page of the signers: each one's checkbox, with the signer's order in an attribute, and
          // the e-mail field of each order ("{order}" in the selector)
          signers: z.object({
            path: z.string().startsWith("/"),
            body: z.record(z.string(), z.unknown()),
            bodyFormat,
            page: selector,
            signer: selector,
            order: z.string().min(1),
            email: z.string().includes("{order}"),
          }),
          // The request; "success" is the whole answer when it worked
          start: z.object({
            path: z.string().startsWith("/"),
            body: z.record(z.string(), z.unknown()),
            bodyFormat,
            success: z.string().min(1),
          }),
        })
        .optional(),
      // Sends a contract in review back to its broker with what is to fix, as a reviewer does on the
      // form of the review: a verdict on each of "tabs" ("{tab}" and "{verdict}", which is "approved"
      // or "refused"), a comment on the field of each thing to fix ("{tab}", "{field}" and "{text}"),
      // the correction request of each comment in the contract's chat ("{label}", "{text}" and
      // "{index}", the comment's number, which "index" finds in the comment's answer; "payload", when
      // given, goes as JSON in "{payload}") and the return itself. "state" is a read: the review has to
      // be in one of the states of "open", without a verdict or a comment yet, and "ready" has to be
      // true once every tab has its verdict. "places" says where each thing to fix is commented, by
      // what the check found (models/bot-messages.js: "missing_attachment:identity", "mother_name",
      // "spouse:mother_name", "spouse", "second_address"): the tab, the field and the label the request
      // shows. "other" is where anything else goes.
      sendBack: z
        .object({
          state: readCall.extend({
            fields: z.object({
              status: fieldPath,
              verdicts: fieldPath,
              comments: fieldPath,
              ready: fieldPath,
            }),
            open: z.array(formCode).min(1),
          }),
          tabs: z.array(formCode).min(1),
          verdict: writeCall.extend({ approved: formCode, refused: formCode }),
          comment: writeCall.extend({
            index: fieldPath,
            // How long a comment may be: 300 without it
            maxLength: z.number().int().min(40).optional(),
          }),
          request: writeCall.extend({
            payload: z.record(z.string(), z.unknown()).optional(),
          }),
          send: writeCall,
          places: z.record(z.string(), formPlace),
          other: formPlace,
        })
        .refine(
          ({ tabs, places, other }) =>
            [...Object.values(places), other].every(({ tab }) =>
              tabs.includes(tab),
            ),
          "Cada lugar de sendBack tem de ficar numa das abas de tabs",
        )
        .optional(),
    })
    .optional(),
});

// Who may receive a contract, once only the code, the name and whether they are online are left
const attendantsSchema = z.array(
  z.object({
    code: z.coerce.number().int().positive(),
    name: z.string().trim().min(1).max(200),
    online: z.boolean().default(false),
    attendant: z.boolean().default(true),
  }),
);

// A limit of contracts in review at once: a whole number, or nothing where the source has no limit
const reviewLimit = z.number().int().min(0).nullable();

// The rows of the review limits, once only the person's code, their limit and the names of their teams
// are left
const reviewLimitsSchema = z.array(
  z.object({
    code: z.coerce.number().int().positive(),
    limit: reviewLimit,
    teams: z.array(z.string().trim().min(1).max(200)),
  }),
);

// The installments of a contract in the ERP, once only what tells one from another is left
const installmentsSchema = z.array(
  z.object({
    // Missing in some, where the source's own screen shows "-"
    number: z
      .union([z.number(), z.string()])
      .nullish()
      .transform((number) => String(number ?? "-")),
    type: z
      .string()
      .nullable()
      .transform((type) => type?.trim() ?? ""),
    amount: z.number().nonnegative(),
    due: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}/)
      .transform((day) => day.slice(0, 10)),
    bill: z
      .union([z.number(), z.string()])
      .nullish()
      .transform((code) => (code ? String(code) : null)),
  }),
);

// The documents of a sale, once only their code and whether they take a digital signature are left
const saleDocumentsSchema = z.array(
  z.object({
    code: z.union([z.number().int(), z.string().min(1)]),
    signable: z.boolean(),
  }),
);

const pageSchema = z.object({
  items: z.array(z.unknown()),
  totalPages: z.number().int().nonnegative(),
  totalRecords: z.number().int().nonnegative(),
});

// Text comes with runs of spaces inside, as in "QD 032      LT 008": they become one space, as on the
// system's own screen, so the identifier matches what people read and type
const text = z.string().transform((value) => value.replace(/\s+/g, " ").trim());
const requiredText = text.pipe(z.string().min(1));
const optionalName = text.nullable().transform((name) => name || null);

const chatSchema = z.array(
  z.object({
    code: z.number().int().positive(),
    type: z.union([z.number().int(), z.string()]),
    senderProfile: z.union([z.number().int(), z.string()]).nullable(),
    senderName: z.string().nullable(),
    sentAt: z.string().min(1),
    text: z.string().nullable(),
    data: z.unknown(),
  }),
);

// Of each notice only its code, its kind, the address it leads to and when it was made: the title and
// the summary are dropped before this
const notificationsSchema = z.array(
  z.object({
    code: z.number().int().positive(),
    kind: z.union([z.number().int(), z.string()]),
    context: z.string().nullable(),
    at: z.string().min(1),
  }),
);

// Of the search for a person only the name, to compare, and the document, to read the registration with
const peopleSchema = z.array(
  z.object({
    name: z.string().nullable(),
    document: z
      .union([z.string(), z.number()])
      .nullable()
      .transform((document) => (document === null ? null : String(document))),
  }),
);

const signaturePageSchema = z.object({
  items: z.array(z.unknown()),
  totalRecords: z.number().int().nonnegative(),
});

// Of each contract in the list of signature requests only the codes and statuses leave the answer: the
// rest, with the attendant's and the client's personal data, is dropped here
const signatureRequestsSchema = z.object({
  code: z.number().int().positive(),
  requests: z
    .array(
      z.object({
        code: z.number().int().positive(),
        status: text,
      }),
    )
    .nullable()
    .transform((requests) => requests ?? []),
});

// Only these fields leave the answer: everything else, personal data included, is dropped here
const contractSchema = z.object({
  code: z.number().int().positive(),
  cityName: requiredText,
  developmentCode: z.union([z.number().int(), requiredText]).transform(String),
  development: requiredText,
  identifier: requiredText,
  clientName: requiredText,
  seller: requiredText,
  broker: optionalName,
  reviewer: optionalName,
  // Zero and the like are nobody
  reviewerCode: z.number().int().positive().nullable().catch(null),
  sentAt: z.iso.datetime({ local: true }),
  sourceStatus: z.number().int().nullable(),
  // Only the reports of the approved read it, so a date that does not read (an empty one of the source
  // system is year 1) is a contract without it, and never stops a reading
  statusSince: z.iso
    .datetime({ local: true })
    .refine((value) => value >= "2000")
    .nullable()
    .catch(null),
});

async function loadConfiguration() {
  const missingSettings = REQUIRED_SETTINGS.filter(
    (name) => !process.env[name],
  );

  if (missingSettings.length > 0) {
    throw new SourceError({
      message: "O acesso ao sistema de origem não está configurado.",
      action: `Preencha ${missingSettings.join(", ")} no .env.local e reinicie o worker.`,
    });
  }

  const url = new URL(process.env.SOURCE_URL);

  if (process.env.NODE_ENV === "production" && url.protocol !== "https:") {
    throw new SourceError({
      message: "O endereço do sistema de origem precisa usar HTTPS.",
      action: "Corrija SOURCE_URL.",
    });
  }

  let profile;

  try {
    const file = await readFile(resolve(process.env.SOURCE_PROFILE), "utf8");
    profile = profileSchema.parse(JSON.parse(file));
  } catch (error) {
    throw new SourceError({
      cause: error,
      message: "O perfil do sistema de origem está ausente ou incompleto.",
      action: "Confira o arquivo apontado por SOURCE_PROFILE.",
    });
  }

  return {
    url,
    login: process.env.SOURCE_LOGIN,
    password: process.env.SOURCE_PASSWORD,
    cities: withLaunchDates(
      parseCities(process.env.SOURCE_CITIES),
      process.env.SOURCE_LAUNCH_DATES,
    ),
    ignoredBrokers: parseNames(process.env.SOURCE_IGNORED_BROKERS),
    distributionExcluded: parseNames(process.env.SOURCE_DISTRIBUTION_EXCLUDED),
    profile,
  };
}

// "Name One,Name Two", each name as its words. Two optional settings have this form, each apart from
// SOURCE_CITIES, so a worker that does not know them reads as before: SOURCE_IGNORED_BROKERS, the
// brokers whose contracts the Terene leaves out (the ones of sales made to test the source system and
// of the company's own), and SOURCE_DISTRIBUTION_EXCLUDED, the people of the review teams a
// distribution never gives a contract to.
function parseNames(setting = "") {
  return setting
    .split(/[,;\n]/)
    .map(nameWords)
    .filter((words) => words.length > 0);
}

// The words of a person's name, without accents or capitals
function nameWords(name) {
  return (name ?? "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

// A person is one of the listed when the words of a listed name come together, whole and in order,
// anywhere in the person's name: "Ana Souza" takes "ANA SOUZA LIMA" and "Maria Ana Souza", and leaves
// "Ana Lima Souza" and "Mariana Souza"
function isListed(listed, name) {
  const words = nameWords(name);

  return listed.some((one) =>
    words.some((_, start) =>
      one.every((word, offset) => words[start + offset] === word),
    ),
  );
}

// Each city once, in the order of the setting: { code, developments }, with no developments meaning all
function parseCities(setting) {
  const entries = setting
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const cities = entries.map((entry) => CITY_ENTRY.exec(entry));
  const codes = cities.map((city) => city?.[1]);

  if (
    cities.length === 0 ||
    cities.includes(null) ||
    new Set(codes).size !== codes.length
  ) {
    throw new SourceError({
      message: "SOURCE_CITIES está num formato que o Terene não entende.",
      action:
        'Use os códigos das cidades separados por vírgula, cada cidade uma vez. Para ler só alguns empreendimentos de uma cidade, ponha os códigos deles depois de ":", separados por "+": 10,20:7+8.',
    });
  }

  return cities.map(([, code, developments]) => ({
    code,
    developments: developments?.split("+") ?? [],
  }));
}

// Each city with its launch date: { code, developments, launchDate }, launchDate null when the setting
// has none for it
function withLaunchDates(cities, setting = "") {
  const dates = new Map();

  for (const entry of setting.split(",").map((item) => item.trim())) {
    if (!entry) {
      continue;
    }

    const [, code, date] = LAUNCH_ENTRY.exec(entry) ?? [];

    if (
      !code ||
      !isCalendarDay(date) ||
      dates.has(code) ||
      !cities.some((city) => city.code === code)
    ) {
      throw new SourceError({
        message:
          "SOURCE_LAUNCH_DATES está num formato que o Terene não entende.",
        action:
          'Para cada cidade de SOURCE_CITIES que tem lançamento, ponha o código, ":" e a data do lançamento, separados por vírgula: 10:2026-12-01,20:2026-11-24.',
      });
    }

    dates.set(code, date);
  }

  return cities.map((city) => ({
    ...city,
    launchDate: dates.get(city.code) ?? null,
  }));
}

// "2026-12-01" is a day of the calendar; "2026-02-30" is not
function isCalendarDay(date) {
  const time = Date.parse(date);

  return (
    !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === date
  );
}

// Signs in and returns a session that reads the contract list of one city per call, one pass each time.
async function connect() {
  const {
    url,
    login,
    password,
    cities,
    ignoredBrokers,
    distributionExcluded,
    profile,
  } = await loadConfiguration();
  const ignoresBroker = (name) => isListed(ignoredBrokers, name);
  const cookies = new Map();
  const allowedPaths = new Set(
    [
      profile.signIn.path,
      profile.contractList.path,
      profile.signatureList?.path,
      profile.signatureDetail?.path,
      profile.chatHistory?.path,
      profile.notifications?.path,
      profile.registration?.search.path,
      profile.registration?.detail.path,
      profile.registration?.attachments.path,
    ].filter(Boolean),
  );
  // Each path by what it reads, for the count of requests the worker logs and the daily limits
  const kinds = new Map(
    [
      [profile.signIn.path, "sign_in"],
      [profile.contractList.path, "list"],
      [profile.signatureList?.path, "signature_list"],
      [profile.signatureDetail?.path, "signature_detail"],
      [profile.chatHistory?.path, "chat"],
      [profile.notifications?.path, "notifications"],
      [profile.registration?.search.path, "registration"],
      [profile.registration?.detail.path, "registration"],
      [profile.registration?.attachments.path, "registration"],
    ].filter(([path]) => Boolean(path)),
  );
  // Two calls that find the session gone at the same time sign in once
  let renewing = null;
  // The pause between two requests, which the rounds also take as the base of their wait after a refusal
  const pauseMs = readPause();

  async function call(path, { method = "POST", query, headers, body }) {
    if (!allowedPaths.has(path)) {
      throw new SourceError({
        message: "Consulta fora da lista permitida.",
        action:
          "O Terene só lê a lista de contratos, o andamento das assinaturas, o chat dos contratos, as notificações da conta do robô e o cadastro dos clientes.",
      });
    }

    const kind = kinds.get(path) ?? "other";

    for (let attempt = 1; ; attempt++) {
      assertRunning();
      await assertWithinLimit(kind);

      try {
        return await paced(async () => {
          count(kind);
          const target = new URL(path, url);

          if (query) {
            target.search = new URLSearchParams(query).toString();
          }

          const response = await fetch(target, {
            method,
            redirect: "manual",
            headers: {
              ...profile.headers,
              ...headers,
              ...(cookies.size > 0 ? { cookie: cookieHeader() } : {}),
            },
            body,
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          });
          rememberCookies(response);

          return { status: response.status, text: await response.text() };
        });
      } catch (error) {
        if (!isNetworkFailure(error)) {
          throw error;
        }

        if (attempt === NETWORK_ATTEMPTS) {
          throw new ServiceError({
            cause: error,
            message: "O sistema de origem não respondeu.",
          });
        }

        await sleep(RETRY_DELAY_MS * attempt);
      }
    }
  }

  function rememberCookies(response) {
    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(";");
      const separator = pair.indexOf("=");
      cookies.set(
        pair.slice(0, separator).trim(),
        pair.slice(separator + 1).trim(),
      );
    }
  }

  function cookieHeader() {
    return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  function renewSession() {
    renewing ??= signIn().finally(() => {
      renewing = null;
    });

    return renewing;
  }

  async function signIn() {
    const { signIn: settings } = profile;
    cookies.clear();

    // The answer describes the account, with personal data: only its status and cookies are used
    const answer = await call(settings.path, {
      headers: {
        "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
      },
      body: new URLSearchParams({
        [settings.userField]: login,
        [settings.passwordField]: digestPassword(
          password,
          settings.passwordDigest,
        ),
      }).toString(),
    });

    const accepted =
      answer.status === 200 &&
      cookies.has(settings.sessionCookie) &&
      answer.text.trim() !== settings.rejectedBody;

    if (!accepted) {
      throw new SourceError({
        message: "O sistema de origem recusou o login do robô.",
        action:
          "Confira SOURCE_LOGIN e SOURCE_PASSWORD no .env.local: a senha pode ter mudado.",
      });
    }
  }

  // "{search}" in the body is empty on a full read, and a contract's code when only that one is wanted
  async function fetchPage(page, { city, search = "" }) {
    const { contractList } = profile;
    const answer = await call(contractList.path, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        fillTemplate(contractList.body, {
          city,
          page,
          pageSize: contractList.pageSize,
          search,
        }),
      ),
    });

    if (SESSION_STATUSES.includes(answer.status)) {
      return SESSION_LOST;
    }

    if (answer.status !== 200) {
      throw new SourceError({
        message: `O sistema de origem recusou a consulta da lista (HTTP ${answer.status}).`,
      });
    }

    let body;

    try {
      body = JSON.parse(answer.text);
    } catch {
      // A page instead of data is the sign-in page of an expired session
      return SESSION_LOST;
    }

    if (get(body, contractList.success) !== true) {
      throw new SourceError({
        message: "O sistema de origem recusou a consulta da lista.",
      });
    }

    const parsed = pageSchema.safeParse({
      items: get(body, contractList.items),
      totalPages: get(body, contractList.totalPages),
      totalRecords: get(body, contractList.totalRecords),
    });

    if (!parsed.success) {
      throw unexpectedFormat(parsed.error);
    }

    return parsed.data;
  }

  function toContract(item, cityCode) {
    const { fields, statuses } = profile.contractList;
    const parsed = contractSchema.safeParse({
      code: get(item, fields.code),
      cityName: get(item, fields.cityName),
      developmentCode: get(item, fields.developmentCode),
      development: get(item, fields.development),
      identifier: get(item, fields.identifier),
      clientName: get(item, fields.clientName),
      seller: get(item, fields.seller),
      broker: get(item, fields.broker) ?? null,
      reviewer: get(item, fields.reviewer) ?? null,
      reviewerCode: fields.reviewerCode
        ? (get(item, fields.reviewerCode) ?? null)
        : null,
      sentAt: get(item, fields.sentAt),
      sourceStatus: get(item, fields.status) ?? null,
      statusSince: fields.statusSince
        ? (get(item, fields.statusSince) ?? null)
        : null,
    });

    if (!parsed.success) {
      throw unexpectedFormat(parsed.error);
    }

    const contract = parsed.data;
    const statusKey =
      contract.sourceStatus === null ? "none" : String(contract.sourceStatus);

    return { ...contract, cityCode, status: statuses[statusKey] ?? "unknown" };
  }

  // Every page of the list of one city, or of what a search finds in it: { contracts, reportedTotals },
  // with the totals the pages reported
  async function readPages(cityCode, search = "") {
    const contracts = [];
    const reportedTotals = new Set();
    let totalPages = 1;

    for (let page = 1; page <= totalPages; page++) {
      let result = await fetchPage(page, { city: cityCode, search });

      if (result === SESSION_LOST) {
        await signIn();
        result = await fetchPage(page, { city: cityCode, search });
      }

      if (result === SESSION_LOST) {
        throw new SourceError({
          message: "O sistema de origem não manteve a sessão do robô.",
        });
      }

      totalPages = result.totalPages;
      reportedTotals.add(result.totalRecords);
      contracts.push(...result.items.map((item) => toContract(item, cityCode)));
    }

    return { contracts, reportedTotals };
  }

  // Without the contracts of the developments left out of the setting
  function ofDevelopments(contracts, city) {
    return city.developments.length > 0
      ? contracts.filter((contract) =>
          city.developments.includes(contract.developmentCode),
        )
      : contracts;
  }

  // One pass over every page of one city of SOURCE_CITIES. The list can change while it is read, so a
  // pass is complete only when every page reported the same total and no contract came twice. The
  // contracts of the developments left out of the setting and the ones of the brokers of
  // SOURCE_IGNORED_BROKERS are read, to tell whether the pass is complete, and then dropped.
  async function readContracts(city) {
    const { contracts, reportedTotals } = await readPages(city.code);
    const codes = new Set(contracts.map((contract) => contract.code));
    const complete =
      codes.size === contracts.length &&
      reportedTotals.size === 1 &&
      reportedTotals.has(contracts.length);
    const inDevelopments = ofDevelopments(contracts, city);
    const kept = inDevelopments.filter(
      (contract) => !ignoresBroker(contract.broker),
    );

    return {
      contracts: kept.sort((first, second) => first.code - second.code),
      // As the list writes it, even when every contract of the city is left out
      cityName: contracts[0]?.cityName ?? null,
      complete,
      duplicates: contracts.length - codes.size,
      leftOut: contracts.length - inDevelopments.length,
      ignored: inDevelopments.length - kept.length,
      reportedTotals: [...reportedTotals],
    };
  }

  // The contracts of one city in one of the app's statuses, by the search of the list: one request when
  // they fit in a page. The search may find its words in another column too, so what comes in another
  // status is dropped, with the same contracts a pass drops.
  async function readStatus(city, status) {
    requireSearch(profile.contractList.body, "contractList");
    const search = profile.contractList.statusSearch?.[status];

    if (!search) {
      throw new SourceError({
        message:
          "O perfil do sistema de origem não diz como buscar os contratos de um status.",
        action: `Acrescente contractList.statusSearch.${status} ao perfil apontado por SOURCE_PROFILE.`,
      });
    }

    const { contracts } = await readPages(city.code, search);

    return ofDevelopments(contracts, city).filter(
      (contract) =>
        contract.status === status && !ignoresBroker(contract.broker),
    );
  }

  // How many requests a pass over so many contracts takes
  function pagesOf(count) {
    return Math.max(1, Math.ceil(count / profile.contractList.pageSize));
  }

  // One contract, searched by its code in the list of its city: null when the list does not have it,
  // or has it with a broker of SOURCE_IGNORED_BROKERS
  async function findContract(code, cityCode) {
    requireSearch(profile.contractList.body, "contractList");
    const search = { city: cityCode, search: String(code) };
    let result = await fetchPage(1, search);

    if (result === SESSION_LOST) {
      await renewSession();
      result = await fetchPage(1, search);
    }

    if (result === SESSION_LOST) {
      throw new SourceError({
        message: "O sistema de origem não manteve a sessão do robô.",
      });
    }

    const found = result.items
      .map((item) => toContract(item, cityCode))
      .find((contract) => Number(contract.code) === Number(code));

    return found && !ignoresBroker(found.broker) ? found : null;
  }

  function signatureSettings(section) {
    const settings = profile[section];

    if (!settings) {
      throw new SourceError({
        message:
          "O perfil do sistema de origem não tem as consultas de assinatura.",
        action:
          "Acrescente signatureList e signatureDetail ao perfil apontado por SOURCE_PROFILE.",
      });
    }

    return settings;
  }

  async function fetchSignaturePage(start, { city, search = "" }) {
    const settings = signatureSettings("signatureList");
    const answer = await call(
      settings.path,
      encodeBody(
        settings.bodyFormat,
        fillTemplate(settings.body, {
          city,
          start,
          pageSize: settings.pageSize,
          search,
        }),
      ),
    );

    if (SESSION_STATUSES.includes(answer.status)) {
      return SESSION_LOST;
    }

    if (answer.status !== 200) {
      throw new SourceError({
        message: `O sistema de origem recusou a consulta dos pedidos de assinatura (HTTP ${answer.status}).`,
      });
    }

    let body;

    try {
      body = JSON.parse(answer.text);
    } catch {
      return SESSION_LOST;
    }

    const parsed = signaturePageSchema.safeParse({
      items: get(body, settings.items),
      totalRecords: get(body, settings.totalRecords),
    });

    if (!parsed.success) {
      throw unexpectedFormat(parsed.error);
    }

    return parsed.data;
  }

  function toSignatureRequests(item) {
    const { fields, requestFields, requestStatuses } =
      signatureSettings("signatureList");
    const requests = get(item, fields.requests);
    const parsed = signatureRequestsSchema.safeParse({
      code: get(item, fields.code),
      requests: Array.isArray(requests)
        ? requests.map((request) => ({
            code: get(request, requestFields.code),
            status: get(request, requestFields.status),
          }))
        : (requests ?? null),
    });

    if (!parsed.success) {
      throw unexpectedFormat(parsed.error);
    }

    const statuses = new Map(
      Object.entries(requestStatuses).map(([label, status]) => [
        labelKey(label),
        status,
      ]),
    );

    return {
      code: parsed.data.code,
      requests: parsed.data.requests.map((request) => ({
        code: request.code,
        status: statuses.get(labelKey(request.status)) ?? "unknown",
      })),
      integration: integrationOf(item),
    };
  }

  // Where a contract stands with the ERP, from its row in the list of signature requests: "none" (never
  // sent), "integrated" or "undone" (every integration it had was deleted or cancelled). Null when the
  // profile does not say where to read it, or the row does not have it as the profile says.
  function integrationOf(row) {
    const { integrations } = signatureSettings("signatureList");
    const listed = integrations ? (get(row, integrations.items) ?? []) : null;

    if (!Array.isArray(listed)) {
      return null;
    }

    const statuses = listed.map((item) => get(item, integrations.status));

    if (statuses.some((status) => status === undefined || status === null)) {
      return null;
    }

    if (statuses.length === 0) {
      return "none";
    }

    const voided = new Set(integrations.void.map(String));

    return statuses.every((status) => voided.has(String(status)))
      ? "undone"
      : "integrated";
  }

  // One contract searched by its code in the list of signature requests of its city: { requests,
  // integration }, or null when the list does not have it
  async function findSignatureRequests(code, cityCode) {
    return (
      (await searchSignatureList(code, cityCode))
        .map(toSignatureRequests)
        .find((contract) => Number(contract.code) === Number(code)) ?? null
    );
  }

  // The rows the list of signature requests gives for a contract's code in its city
  async function searchSignatureList(code, cityCode) {
    requireSearch(signatureSettings("signatureList").body, "signatureList");
    const search = { city: cityCode, search: String(code) };
    let result = await fetchSignaturePage(0, search);

    if (result === SESSION_LOST) {
      await renewSession();
      result = await fetchSignaturePage(0, search);
    }

    if (result === SESSION_LOST) {
      throw new SourceError({
        message: "O sistema de origem não manteve a sessão do robô.",
      });
    }

    return result.items;
  }

  // Whether one contract was sent to the ERP, from its row in the list of signature requests:
  // { integrated, beforeReview }, or null when the list does not have the contract. beforeReview is
  // false when the source only sends it once its review is approved.
  async function readIntegration(code, cityCode) {
    const settings = signatureSettings("signatureList");

    if (!settings.integrations) {
      throw new SourceError({
        message:
          "O perfil do sistema de origem não diz onde ler a integração do contrato.",
        action:
          "Acrescente signatureList.integrations ao perfil apontado por SOURCE_PROFILE.",
      });
    }

    const { items, status, beforeReview } = settings.integrations;
    const row = (await searchSignatureList(code, cityCode)).find(
      (item) => Number(get(item, settings.fields.code)) === Number(code),
    );

    if (!row) {
      return null;
    }

    const integration = integrationOf(row);

    // The bot decides whether to send the contract by this, so it never guesses
    if (integration === null) {
      throw unexpectedFields([`${items}.${status}`]);
    }

    return {
      integrated: integration === "integrated",
      beforeReview: beforeReview ? get(row, beforeReview) !== false : true,
    };
  }

  // The newest notices of the robot's account, newest first: [{ code, kind, contract, at }]. contract
  // is the contract a notice is about, or null when it is about something else. A read: nothing is
  // marked as read.
  async function readNotifications() {
    const settings = profile.notifications;

    if (!settings) {
      throw new SourceError({
        message:
          "O perfil do sistema de origem não tem a consulta das notificações.",
        action:
          "Acrescente notifications ao perfil apontado por SOURCE_PROFILE.",
      });
    }

    let body = null;

    for (let attempt = 1; attempt <= 2 && body === null; attempt++) {
      const answer = await call(settings.path, {
        method: "GET",
        query: fillTemplate(settings.query, { size: String(settings.size) }),
      });

      if (!SESSION_STATUSES.includes(answer.status)) {
        if (answer.status !== 200) {
          throw new SourceError({
            message: `O sistema de origem recusou a consulta das notificações (HTTP ${answer.status}).`,
          });
        }

        try {
          body = JSON.parse(answer.text);
        } catch {
          // A page instead of data: the sign-in page of a session that ended
        }
      }

      if (body === null && attempt === 1) {
        await renewSession();
      }
    }

    if (body === null) {
      throw new SourceError({
        message: "O sistema de origem não manteve a sessão do robô.",
      });
    }

    if (get(body, settings.success) !== true) {
      throw new SourceError({
        message: "O sistema de origem recusou a consulta das notificações.",
      });
    }

    const items = get(body, settings.items) ?? [];
    const parsed = notificationsSchema.safeParse(
      Array.isArray(items)
        ? items.map((item) => ({
            code: get(item, settings.fields.code),
            kind: get(item, settings.fields.kind),
            context: get(item, settings.fields.context) ?? null,
            at: get(item, settings.fields.at),
          }))
        : items,
    );

    if (!parsed.success) {
      throw unexpectedFormat(parsed.error);
    }

    return parsed.data
      .map((notice) => {
        // "2026-12-19 10:41:16", in the source's time zone
        const at = notice.at.replace(" ", "T");

        if (Number.isNaN(Date.parse(at))) {
          throw unexpectedFields([settings.fields.at]);
        }

        return {
          code: notice.code,
          kind: String(notice.kind),
          contract: contractOfContext(notice.context, settings.contract),
          at: toInstant(at, profile.timeZone),
        };
      })
      .sort((first, second) => second.code - first.code);
  }

  // One pass over the list of signature requests of every city of SOURCE_CITIES. Like the contract
  // list, it can change while it is read: the pass says whether, in every city, every page reported the
  // same total and no contract came twice. The sweep looks up only the contracts the reading saved, so
  // the other developments of a city are not left out here.
  // The requests of every city of SOURCE_CITIES, or of the cities in cityCodes only
  async function readSignatureRequests({ cityCodes = null } = {}) {
    const contracts = new Map();
    const integrations = new Map();
    let complete = true;

    for (const city of cities) {
      if (cityCodes && !cityCodes.includes(city.code)) {
        continue;
      }

      const read = await readSignatureRequestsOf(city.code);

      for (const [code, { requests, integration }] of read.contracts) {
        contracts.set(code, requests);

        if (integration !== null) {
          integrations.set(code, integration);
        }
      }

      complete &&= read.complete;
    }

    return { contracts, integrations, complete };
  }

  async function readSignatureRequestsOf(cityCode) {
    const contracts = new Map();
    const reportedTotals = new Set();
    let repeated = 0;
    let start = 0;

    for (let page = 1; page <= MAX_SIGNATURE_PAGES; page++) {
      let result = await fetchSignaturePage(start, { city: cityCode });

      if (result === SESSION_LOST) {
        await renewSession();
        result = await fetchSignaturePage(start, { city: cityCode });
      }

      if (result === SESSION_LOST) {
        throw new SourceError({
          message: "O sistema de origem não manteve a sessão do robô.",
        });
      }

      reportedTotals.add(result.totalRecords);

      for (const item of result.items) {
        const contract = toSignatureRequests(item);

        if (contracts.has(contract.code)) {
          repeated++;
        }

        contracts.set(contract.code, contract);
      }

      start += result.items.length;

      if (result.items.length === 0 || start >= result.totalRecords) {
        break;
      }
    }

    return {
      contracts,
      complete:
        repeated === 0 &&
        reportedTotals.size === 1 &&
        reportedTotals.has(contracts.size),
    };
  }

  async function fetchSignatureDetail(requestCode) {
    const settings = signatureSettings("signatureDetail");
    const answer = await call(
      settings.path,
      encodeBody(
        settings.bodyFormat,
        fillTemplate(settings.body, { request: requestCode }),
      ),
    );

    if (SESSION_STATUSES.includes(answer.status)) {
      return SESSION_LOST;
    }

    if (answer.status !== 200) {
      throw new SourceError({
        message: `O sistema de origem recusou a consulta do pedido de assinatura (HTTP ${answer.status}).`,
      });
    }

    const $ = cheerio.load(answer.text);

    if ($(settings.page).length === 0) {
      return SESSION_LOST;
    }

    const roles = settings.roles.map(({ role, pattern: source }) => ({
      role,
      pattern: new RegExp(source),
    }));
    const statuses = new Map(
      Object.entries(settings.statuses).map(([label, status]) => [
        labelKey(label),
        status,
      ]),
    );

    // Only each signer's side and status leave the page: names, e-mails and phones stay behind
    return $(settings.signers)
      .toArray()
      .map((row) => {
        const group = labelKey($(row).find(settings.group).first().text());
        const status = labelKey($(row).find(settings.status).first().text());

        return {
          role:
            roles.find(({ pattern }) => pattern.test(group))?.role ?? "other",
          status: statuses.get(status) ?? "unknown",
        };
      });
  }

  // Who signed one request, signer by signer
  async function readSignatureDetail(requestCode) {
    let signers = await fetchSignatureDetail(requestCode);

    if (signers === SESSION_LOST) {
      await renewSession();
      signers = await fetchSignatureDetail(requestCode);
    }

    if (signers === SESSION_LOST) {
      throw new SourceError({
        message:
          "O detalhe do pedido de assinatura não veio, nem depois de entrar de novo no sistema de origem.",
        action:
          "As consultas podem ter mudado: confira o perfil apontado por SOURCE_PROFILE.",
      });
    }

    if (signers.length === 0) {
      throw new SourceError({
        message: "O pedido de assinatura veio sem nenhum signatário.",
        action:
          "Se acontecer com todos os pedidos, confira os seletores do perfil apontado por SOURCE_PROFILE.",
      });
    }

    return signers;
  }

  async function fetchChat(contractCode) {
    const settings = profile.chatHistory;
    const answer = await call(settings.path, {
      method: "GET",
      query: fillTemplate(settings.query, { contract: contractCode }),
    });

    if (SESSION_STATUSES.includes(answer.status)) {
      return SESSION_LOST;
    }

    if (answer.status !== 200) {
      throw new SourceError({
        message: `O sistema de origem recusou a consulta do chat (HTTP ${answer.status}).`,
      });
    }

    let body;

    try {
      body = JSON.parse(answer.text);
    } catch {
      return SESSION_LOST;
    }

    if (get(body, settings.success) !== true) {
      throw new SourceError({
        message: "O sistema de origem recusou a consulta do chat.",
      });
    }

    const items = get(body, settings.items) ?? [];
    const parsed = chatSchema.safeParse(
      Array.isArray(items)
        ? items.map((item) => ({
            code: get(item, settings.fields.code),
            type: get(item, settings.fields.type),
            senderProfile: get(item, settings.fields.senderProfile) ?? null,
            senderName: get(item, settings.fields.senderName) ?? null,
            sentAt: get(item, settings.fields.sentAt),
            text: get(item, settings.fields.text) ?? null,
            data: get(item, settings.fields.data),
          }))
        : items,
    );

    if (!parsed.success) {
      throw unexpectedFormat(parsed.error);
    }

    return parsed.data.map((message) => toChatMessage(message, settings));
  }

  // Only what a pendência needs leaves each message: its type, the sender's role, whether it is the
  // automatic reviewer, when it was sent; for requests the field and the description; for the automatic
  // reviewer's state messages the lists of what is missing. Descriptions and lists go through
  // maskPersonalData. The conversation's text and the signers' names never leave.
  function toChatMessage(message, settings) {
    const type = settings.types[String(message.type)] ?? "other";
    const data = parseData(message.data);
    const automatic = new RegExp(settings.automaticSender, "i").test(
      message.senderName ?? "",
    );
    const base = {
      code: message.code,
      type,
      from: automatic
        ? "automatic"
        : (settings.senders[String(message.senderProfile)] ?? "other"),
      sentAt: toInstant(message.sentAt, profile.timeZone),
    };

    if (type === "request" && data) {
      return {
        ...base,
        request: {
          field: cleanText(get(data, settings.request.field)) || null,
          description: settings.request.description
            ? describeRequest(get(data, settings.request.description))
            : null,
        },
      };
    }

    if (type === "text" && automatic) {
      const state = readAutomaticState(message.text, settings.automaticState);
      return state ? { ...base, state } : base;
    }

    if (type === "request_status" && data) {
      return {
        ...base,
        statusChange: {
          request: Number(get(data, settings.requestStatus.request)) || null,
          status:
            settings.requestStatuses[
              String(get(data, settings.requestStatus.status))
            ] ?? "unknown",
        },
      };
    }

    return base;
  }

  // The chat of one contract, oldest message first
  async function readChat(contractCode) {
    if (!profile.chatHistory) {
      throw new SourceError({
        message: "O perfil do sistema de origem não tem a consulta do chat.",
        action: "Acrescente chatHistory ao perfil apontado por SOURCE_PROFILE.",
      });
    }

    let messages = await fetchChat(contractCode);

    if (messages === SESSION_LOST) {
      await renewSession();
      messages = await fetchChat(contractCode);
    }

    if (messages === SESSION_LOST) {
      throw new SourceError({
        message: "O sistema de origem não manteve a sessão do robô.",
      });
    }

    return messages.sort(
      (first, second) =>
        Date.parse(first.sentAt) - Date.parse(second.sentAt) ||
        first.code - second.code,
    );
  }

  function registrationSettings() {
    if (!profile.registration) {
      throw new SourceError({
        message:
          "O perfil do sistema de origem não tem as consultas do cadastro do cliente.",
        action:
          "Acrescente registration ao perfil apontado por SOURCE_PROFILE.",
      });
    }

    return profile.registration;
  }

  // The answer of one of the registration's queries as JSON. A page instead of data is the sign-in page
  // of an expired session: it signs in again, once.
  async function fetchRegistration(path, request, what) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const answer = await call(path, request);

      if (!SESSION_STATUSES.includes(answer.status)) {
        if (answer.status !== 200) {
          throw new SourceError({
            message: `O sistema de origem recusou a consulta ${what} (HTTP ${answer.status}).`,
          });
        }

        try {
          return JSON.parse(answer.text);
        } catch {
          // falls through to sign in again
        }
      }

      if (attempt === 1) {
        await renewSession();
      }
    }

    throw new SourceError({
      message: "O sistema de origem não manteve a sessão do robô.",
    });
  }

  // The documents of the people with exactly this name, among the seller's clients or, with no seller,
  // among everyone's
  async function searchPeople(name, seller) {
    const { search } = registrationSettings();
    const body = await fetchRegistration(
      search.path,
      {
        method: "GET",
        query: fillTemplate(search.query, { name, seller }),
      },
      "da busca do cliente",
    );
    const items = get(body, search.items);
    const parsed = peopleSchema.safeParse(
      Array.isArray(items)
        ? items.map((item) => ({
            name: get(item, search.fields.name) ?? null,
            document: get(item, search.fields.document) ?? null,
          }))
        : items,
    );

    if (!parsed.success) {
      throw unexpectedFormat(parsed.error);
    }

    const wanted = labelKey(name);

    return new Set(
      parsed.data
        .filter((person) => person.document && labelKey(person.name) === wanted)
        .map((person) => person.document),
    );
  }

  // One person's registration and the kinds of what is attached to it
  async function readPerson(document) {
    const { detail, attachments } = registrationSettings();
    const body = await fetchRegistration(
      detail.path,
      encodeBody(detail.bodyFormat, fillTemplate(detail.body, { document })),
      "do cadastro do cliente",
    );
    const record = detail.root ? get(body, detail.root) : body;

    if (!record || typeof record !== "object" || Array.isArray(record)) {
      throw unexpectedFields(["registration.detail.root"]);
    }

    const filesBody = await fetchRegistration(
      attachments.path,
      encodeBody(
        attachments.bodyFormat,
        fillTemplate(attachments.body, { document }),
      ),
      "dos anexos do cliente",
    );
    const files = attachments.root
      ? get(filesBody, attachments.root)
      : filesBody;

    if (!Array.isArray(files)) {
      throw unexpectedFields(["registration.attachments.root"]);
    }

    return {
      record,
      kinds: files.map(
        (file) =>
          attachments.kinds[String(get(file, attachments.type))] ?? "other",
      ),
      // Where each file is: used to read the documents, and kept inside this function's callers
      addresses: attachments.file
        ? files.map((file) => get(file, attachments.file.url) ?? null)
        : [],
    };
  }

  // Where the file of an attachment is, or null for an address out of the system's own host and of
  // the hosts the profile lists
  function fileTarget(address) {
    const { file } = registrationSettings().attachments;
    let target;

    try {
      target = new URL(String(address));
    } catch {
      return null;
    }

    const allowed =
      ["http:", "https:"].includes(target.protocol) &&
      (target.host === new URL(url).host || file.hosts.includes(target.host));

    return allowed ? target : null;
  }

  // The bytes of one attachment, or null when it cannot be read: an address out of the listed hosts,
  // a file that is gone or too large, a host that does not answer. No cookie of the session goes with
  // the request, and the address is never logged.
  async function fetchFile(address, signal) {
    const target = fileTarget(address);

    if (!target) {
      return null;
    }

    assertRunning();

    try {
      return await paced(async () => {
        count("file");
        const response = await fetch(target, {
          redirect: "error",
          signal: AbortSignal.any([
            AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            ...(signal ? [signal] : []),
          ]),
        });

        if (!response.ok || !response.body) {
          await response.body?.cancel();
          return null;
        }

        const chunks = [];
        let size = 0;

        // Leaving the loop drops the rest of the file
        for await (const chunk of response.body) {
          size += chunk.length;

          if (size > MAX_FILE_BYTES) {
            return null;
          }

          chunks.push(chunk);
        }

        usage.bytes += size;
        return Buffer.concat(chunks);
      }, signal);
    } catch (error) {
      signal?.throwIfAborted();

      if (halted) {
        throw error;
      }

      return null;
    }
  }

  // When one attachment was sent, in milliseconds, as its server tells in Last-Modified, or null when
  // it does not tell. Only the headers are asked for: the file is not read.
  async function fileSentAt(address, signal) {
    const target = fileTarget(address);

    if (!target) {
      return null;
    }

    assertRunning();

    try {
      return await paced(async () => {
        count("file_header");
        const response = await fetch(target, {
          method: "HEAD",
          redirect: "error",
          signal: AbortSignal.any([
            AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            ...(signal ? [signal] : []),
          ]),
        });
        const sentAt = Date.parse(response.headers.get("last-modified") ?? "");

        return response.ok && Number.isFinite(sentAt) ? sentAt : null;
      }, signal);
    } catch (error) {
      signal?.throwIfAborted();

      if (halted) {
        throw error;
      }

      return null;
    }
  }

  // How many of the attachments were sent after a moment: { at, files, undated }, with undated the
  // ones whose server did not tell. No date of a file leaves here, only the count.
  async function countSentSince(addresses, since, signal) {
    let files = 0;
    let undated = Math.max(addresses.length - MAX_FILES_READ, 0);

    for (const address of addresses.slice(0, MAX_FILES_READ)) {
      signal?.throwIfAborted();

      const sentAt =
        address === null ? null : await fileSentAt(address, signal);

      if (sentAt === null) {
        undated++;
      } else if (sentAt > since.getTime()) {
        files++;
      }
    }

    return { at: since.toISOString(), files, undated };
  }

  // What the attachments tell once they are read, one file at a time and only while there is something to
  // look for: a required document not there by its type (missing, told by settleMissing) or a field of
  // the registration no document showed yet (comparison). The client's own files come first; the ones of
  // the people linked to it are read for what may be in them. The text read stays here: only the kinds
  // of document recognized and a word for each field compared leave. With a looker (infra/vision.js), a
  // file of the client with a page no word recognizes, or with more pages than the reader reads, is
  // shown to a model, which answers with kinds too.
  async function readDocuments({
    holder,
    linked,
    missing,
    comparison,
    reader,
    vision,
    fileOf,
    signal,
  }) {
    const { recognize } = registrationSettings().attachments;
    const files = [holder, ...linked].flatMap((person, index) =>
      person.addresses.map((address, position) => ({
        address,
        filedAs: person.kinds[position],
        linked: index > 0,
        // Past the first ones of each person a file is never read, and stays unsettled
        skipped: position >= MAX_FILES_READ,
        // Null until it is tried, then whether it could be read
        read: null,
        // The documents recognized in its pages: a file may hold more than one
        kinds: [],
        // Whether what the file holds is told, so that nothing missing can be in it
        settled: false,
        seen: false,
        suggested: [],
      })),
    );
    // The pages read, to set the registration against
    const pages = [];
    const settle = () =>
      settleMissing(missing, files, recognize, vision?.kinds);
    const isMissing = (inLinked) =>
      settle().missingAttachments.some(
        (rule) => !inLinked || rule.inLinked.length > 0,
      );
    const unshown = () =>
      comparison.compare(pages).filter(({ state }) => state !== "matches");

    for (const file of files) {
      signal?.throwIfAborted();

      if (
        file.skipped ||
        !(
          isMissing(file.linked) ||
          unshown().some(({ inLinked }) => inLinked || !file.linked)
        )
      ) {
        continue;
      }

      const bytes = file.address === null ? null : await fileOf(file.address);
      const document =
        bytes &&
        (await reader.read(bytes, {
          recognized: (text) => recognizePage(text, recognize) !== null,
          // The form of an app's card is text, and what fills it in is a picture
          lacks: (text) => {
            const page = pageOf({ text, sure: text }, file, recognize);

            return comparison
              .compare([page])
              .some(
                ({ state, kinds }) =>
                  state !== "matches" && kinds.includes(page.kind),
              );
          },
        }));

      file.read = Boolean(document);

      if (!document) {
        continue;
      }

      const read = document.pages.map((page) => pageOf(page, file, recognize));

      pages.push(...read);
      file.kinds = kindsOf(read);
      file.settled = isSettled(document, read);

      // The words left a page untold, and what is missing may be in it: the model looks at the file.
      // Only when it can name something still missing: with nothing but a document it does not tell
      // (whose identity card it is), its answer would change nothing, and the file stays here.
      const seen =
        vision &&
        !file.linked &&
        document.pageCount <= vision.maxPages &&
        !file.settled &&
        settle().missingAttachments.some(({ kinds }) =>
          kinds.some((kind) => vision.says.includes(kind)),
        )
          ? await vision.look(bytes, { signal })
          : null;

      // In shadow, what the model says is kept apart and settles nothing
      if (seen?.shadow) {
        file.suggested = seen.kinds;
      } else if (seen) {
        file.kinds = [...new Set([...file.kinds, ...seen.kinds])];
        file.settled = seen.settled;
        file.seen = true;
      }
    }

    const { missingAttachments } = settle();
    const suggested = new Set(files.flatMap((file) => file.suggested));

    return {
      missingAttachments,
      documentsRead: files.filter(({ read }) => read === true).length,
      documentsUnread: files.filter(({ read }) => read === false).length,
      documentsSeen: files.filter(({ seen }) => seen).length,
      documentsSuggested: missingAttachments
        .filter(({ kinds }) => kinds.some((kind) => suggested.has(kind)))
        .map(({ id }) => id),
      misfiled: misfiledAmong(files),
      compared: comparison
        .compare(pages)
        .map(({ id, label, of, state }) => ({ id, label, of, state })),
    };
  }

  // What the documents attached show of the client and of the spouses, as the model with vision reads
  // them, for the fields the profile names: { found: [{ rule, of, person, value, from, corrects }],
  // asked }, with "of" null for the client and "spouse" for a spouse, "from" the kind of the document
  // and "asked" the files the model read. A field in blank that a document shows is found, and so is
  // one filled in that the document prints another way ("corrects"). Whose a document is, documentsOf
  // tells. A field two of the person's documents print in two ways is left alone, and so is a parent's
  // name that is the person's own or the other parent's: it was read in the wrong place. The person's
  // own name is the one their documents give them today (documentFields.namesNow), by the marital
  // status of their registration or, without one there, of the client's. The values are for who writes
  // the registration: nothing of them leaves this file.
  async function readFilled({ holder, linked, vision, fileOf, signal }) {
    const { fill, maritalStatus } = registrationSettings().detail;
    const fieldsOf = (rules, { record }) =>
      rules
        .filter(({ reads }) => vision.reads.includes(reads))
        .map((rule) => {
          const kept = requireField(record, rule.field);

          return {
            rule,
            kept,
            blank: isBlank(kept) || rule.blankValues.includes(String(kept)),
          };
        });
    const subjects = [
      { person: holder, of: null, fields: fieldsOf(fill.holder, holder) },
      ...linked.map((person) => ({
        person,
        of: "spouse",
        fields: fieldsOf(fill.spouse, person),
      })),
    ].filter(({ fields }) => fields.length > 0);
    const wanted = new Set(
      subjects.flatMap(({ fields }) =>
        fields.flatMap(({ rule }) => rule.kinds),
      ),
    );
    const files = [holder, ...linked]
      .flatMap((person) =>
        person.addresses.slice(0, MAX_FILES_READ).map((address, position) => ({
          address,
          filedAs: person.kinds[position],
        })),
      )
      .filter(({ address, filedAs }) => address !== null && wanted.has(filedAs))
      .slice(0, MAX_FILES_FILLED);
    const printed = [];
    let asked = 0;

    for (const file of files) {
      signal?.throwIfAborted();

      const bytes = await fileOf(file.address);
      const people = bytes ? await vision.read(bytes, { signal }) : null;

      if (people) {
        asked++;
        printed.push(
          ...people
            .filter(({ kind }) => kind !== "other")
            .map((person) => ({ ...person, filedAs: file.filedAs })),
        );
      }
    }

    const found = subjects.flatMap(({ person, of, fields }) => {
      const theirs = documentsOf(printed, person.record, fill);
      const status =
        maritalStatusOf(person.record, maritalStatus) ??
        maritalStatusOf(holder.record, maritalStatus);
      const isParent = ({ reads }) => documentFields.parents.includes(reads);

      return fields.flatMap(({ rule, kept, blank }) => {
        const filed = theirs.filter(({ filedAs }) =>
          rule.kinds.includes(filedAs),
        );
        const values =
          rule.reads === "name"
            ? documentFields.namesNow(filed, status)
            : filed
                .map((document) => ({
                  value: documentFields.filledValue(
                    rule.reads,
                    document[rule.reads],
                  ),
                  from: document.kind,
                }))
                .filter(({ value }) => value !== null);

        if (new Set(values.map(({ value }) => value)).size !== 1) {
          return [];
        }

        const [{ value, from }] = values;
        const otherNames = [
          requireField(person.record, fill.name),
          ...fields
            .filter((other) => other.rule !== rule && isParent(other.rule))
            .map((other) => other.kept),
        ];

        if (
          isParent(rule) &&
          otherNames.some((name) => documentFields.sameName(value, name))
        ) {
          return [];
        }

        if (blank) {
          return [{ rule, of, person, value, from, corrects: false }];
        }

        return documentFields.printsAnother(rule.reads, kept, value)
          ? [{ rule, of, person, value, from, corrects: true }]
          : [];
      });
    });

    return { found, asked };
  }

  // The registration of the client of one contract, as marks: { person: "not_found" } when nobody has
  // the client's name, { person: "ambiguous" } when two people do, or what registrationMarks tells of
  // the person. The seller's clients come first; without one there, everyone's. since: the moment of
  // a reviewer's request, to tell how many attachments were sent after it (sentSince).
  // The one person with the client's name: { document, outsideSeller }, or { document: null, person }
  // with "not_found" or "ambiguous". The seller's clients come first; without one there, everyone's.
  async function findPerson(clientName, seller) {
    const settings = registrationSettings();
    const bySeller = Object.values(settings.search.query).includes("{seller}");
    const sellers = bySeller && seller ? [seller, ""] : [""];

    for (const [index, from] of sellers.entries()) {
      const documents = await searchPeople(clientName, from);

      if (documents.size > 1) {
        return { document: null, person: "ambiguous" };
      }

      if (documents.size === 1) {
        return { document: [...documents][0], outsideSeller: index > 0 };
      }
    }

    return { document: null, person: "not_found" };
  }

  async function readRegistration({
    clientName,
    seller,
    reader = null,
    vision = null,
    since = null,
    signal,
  }) {
    const settings = registrationSettings();
    const { document, outsideSeller, person } = await findPerson(
      clientName,
      seller,
    );

    if (document === null) {
      return { person };
    }

    const holder = await readPerson(document);
    const company = isCompany(holder.record, settings.detail);
    // A person's spouses, a company's representatives
    const linked = [];

    for (const linkedDocument of linkedDocuments(
      holder.record,
      settings,
      company,
    )) {
      linked.push(await readPerson(linkedDocument));
    }

    const marks = registrationMarks(settings, holder, linked, company);

    const comparison = comparisonOf(settings, holder, linked, company);
    // Each file is asked for once, whoever reads it: the local reader, the model, or both
    const fetched = new Map();
    const fileOf = (address) => {
      if (!fetched.has(address)) {
        fetched.set(address, fetchFile(address, signal));
      }

      return fetched.get(address);
    };

    // A required document that is not there by its type may be there under another type, inside a file
    // with more than one document or in the registration of somebody linked to the client: with a
    // reader, the attachments are read to tell. So they are when the profile has fields to compare with
    // what the documents say.
    if (
      reader &&
      settings.attachments.file &&
      settings.attachments.recognize.length > 0 &&
      (marks.missingAttachments.length > 0 || comparison.compare([]).length > 0)
    ) {
      Object.assign(
        marks,
        await readDocuments({
          holder,
          linked,
          missing: marks.missingAttachments,
          comparison,
          reader,
          vision,
          fileOf,
          signal,
        }),
      );
    }

    // A field in blank may be in a document the person attached, and one filled in may be there in
    // another way: a model with vision reads them to tell which. What it reads stays in here.
    if (vision?.read && settings.detail.fill && !company) {
      const read = () =>
        readFilled({
          holder,
          linked: marks.couple ? linked : [],
          vision,
          fileOf,
          signal,
        });
      const shown = await read();
      // That a registration is wrong is said only of what the model reads the same way twice, each
      // time on its own
      const again = shown.found.some(({ corrects }) => corrects)
        ? await read()
        : shown;

      marks.fillable = shown.found
        .filter((first) => !first.corrects || isFoundAgain(first, again))
        .map(shownField);
      marks.documentsFilled = shown.asked;
    }

    // A reviewer asked for something: whether a file of the client, of the spouse or of the
    // representative arrived since
    if (since !== null && settings.attachments.file?.lastModified) {
      marks.sentSince = await countSentSince(
        [holder, ...linked].flatMap(({ addresses }) => addresses),
        since,
        signal,
      );
    }

    return { person: "found", outsideSeller, ...marks };
  }

  // The write calls. Their paths are a list apart from the reads', and they exist only with
  // SOURCE_WRITES=on in the worker's environment and a "writes" section in the profile.
  const writes =
    process.env.SOURCE_WRITES === "on" ? (profile.writes ?? null) : null;
  const writePaths = new Set(
    [
      writes?.approve?.path,
      writes?.approveWithPending?.path,
      writes?.take?.path,
      writes?.release?.path,
      writes?.chatMessage?.path,
      writes?.integrate?.path,
      writes?.registration?.path,
      writes?.registration?.form?.path,
      ...(writes?.bill?.sources ?? []).flatMap(({ installments, issue }) => [
        installments.path,
        issue.path,
      ]),
      writes?.bill?.file.path,
      writes?.assign?.path,
      writes?.assign?.attendants.path,
      writes?.assign?.limits?.path,
      writes?.cancelSignature?.path,
      writes?.collectSignature?.documents.path,
      writes?.collectSignature?.signers.path,
      writes?.collectSignature?.start.path,
      writes?.sendBack?.state.path,
      writes?.sendBack?.verdict.path,
      writes?.sendBack?.comment.path,
      writes?.sendBack?.request.path,
      writes?.sendBack?.send.path,
    ].filter(Boolean),
  );

  function writeSettings(section) {
    const settings = writes?.[section];

    if (!settings) {
      throw new SourceError({
        message:
          process.env.SOURCE_WRITES === "on"
            ? "O perfil do sistema de origem não tem esta ação."
            : "A escrita no sistema de origem está desligada.",
        action:
          "Nada foi mudado no sistema de origem. A escrita só liga com SOURCE_WRITES=on no worker e as chamadas no perfil.",
      });
    }

    return settings;
  }

  // One call, never repeated on a network failure: a write that did not answer may still have gone
  // through. "{name}" in the path is filled in from values.
  async function send(template, values, { method = "POST", headers, body }) {
    if (!writes || !writePaths.has(template)) {
      throw new SourceError({
        message: "Chamada de escrita fora da lista permitida.",
        action: "Nada foi mudado no sistema de origem.",
      });
    }

    const path = template.replace(/\{(\w+)\}/g, (_, key) =>
      encodeURIComponent(String(values[key])),
    );

    assertRunning();

    return paced(async () => {
      count("action");
      let response;

      try {
        response = await fetch(new URL(path, url), {
          method,
          redirect: "manual",
          headers: {
            ...profile.headers,
            ...headers,
            ...(cookies.size > 0 ? { cookie: cookieHeader() } : {}),
          },
          body,
          signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
        });
      } catch (error) {
        throw new ServiceError({
          cause: error,
          message: "O sistema de origem não respondeu.",
        });
      }

      rememberCookies(response);
      return { status: response.status, text: await response.text() };
    });
  }

  // A read made for a write: with the session gone, it signs in and asks again
  async function sendRead(template, values, options, what) {
    let answer = await send(template, values, options);

    if (SESSION_STATUSES.includes(answer.status)) {
      await renewSession();
      answer = await send(template, values, options);
    }

    if (answer.status !== 200) {
      throw new SourceError({
        message: `O sistema de origem recusou a consulta ${what} (HTTP ${answer.status}).`,
      });
    }

    return answer.text;
  }

  // The write itself, once. With the session gone it is not asked again: the contract is read again to
  // see what happened.
  async function sendWrite(template, values, options, what) {
    const answer = await send(template, values, options);

    if (SESSION_STATUSES.includes(answer.status)) {
      throw new SourceError({
        message: `O sistema de origem pediu login de novo na hora de ${what}.`,
        action:
          "Confira o contrato no sistema de origem antes de pedir de novo.",
      });
    }

    if (answer.status !== 200) {
      throw new SourceError({
        message: `O sistema de origem recusou ${what} (HTTP ${answer.status}).`,
        action:
          "Confira o contrato no sistema de origem antes de pedir de novo.",
      });
    }

    return answer.text;
  }

  // A write that answers JSON with a flag. Only the flag and the reason it gives leave it; "what" says
  // it in the error ("aprovou o contrato").
  async function writeJson(section, values, { doing, done, file = null }) {
    const settings = writeSettings(section);
    const body = fillTemplate(settings.body, values);
    const text = await sendWrite(
      settings.path,
      {},
      file
        ? encodeForm(body, settings.file, file)
        : encodeBody(settings.bodyFormat, body),
      doing,
    );
    assertDone(settings, text, done);
  }

  // What a write answered: nothing when its flag says it worked, or the reason it gives. masked: the
  // reason may quote a client's data, and goes without the numbers and the e-mails.
  function assertDone(settings, text, done, { masked = false } = {}) {
    const answer = parseJson(text);

    if (answer === undefined) {
      throw unexpectedFields(["(raiz)"]);
    }

    if (get(answer, settings.success) === (settings.successValue ?? true)) {
      return;
    }

    const failures = settings.failures ? get(answer, settings.failures) : [];
    const reason = [
      get(answer, settings.message),
      ...(Array.isArray(failures) ? failures : []),
    ]
      .filter((item) => typeof item === "string" && item.trim() !== "")
      .map((item) => (masked ? maskPersonalData(item) : item))
      .join(" ")
      .slice(0, DESCRIPTION_MAX_LENGTH);

    throw new SourceError({
      message: reason
        ? `O sistema de origem não ${done}: ${reason}`
        : `O sistema de origem não ${done}.`,
      action: "Confira o contrato no sistema de origem.",
    });
  }

  // What the bot would write in the registration of a contract's client: { person, fields, save }.
  // fields are the fields of the client and of the spouses that a document of theirs shows, in blank or
  // filled in another way ("corrects"): { id, label, of, from, corrects }, as readRegistration tells
  // them, but only the ones the model read the same way twice, and that the save knows where to put.
  // save() writes them, once, and reads the registration again: { filled, changed }, the fields that
  // are there now and the names of the save's values that came back other than they went. What the
  // documents say stays in here, in the memory of this call: a plan is not kept, and is made again
  // when the time to save comes.
  async function planFill({ clientName, seller, vision, signal, only = null }) {
    const settings = writeSettings("registration");
    const registration = registrationSettings();
    const { detail } = registration;
    const found = await findPerson(clientName, seller);

    if (found.document === null) {
      return { person: found.person, fields: [], left: [] };
    }

    const holder = await readPerson(found.document);

    if (
      !detail.fill ||
      !detail.linked ||
      !vision?.read ||
      isCompany(holder.record, detail)
    ) {
      return { person: "found", fields: [], left: [] };
    }

    const links = await readLinks(holder);
    const spouses = links
      .filter(({ link }) =>
        detail.linked.spouseKinds.includes(
          String(get(link, detail.linked.kind)),
        ),
      )
      .map(({ person }) => person)
      .slice(0, MAX_LINKED);
    const { couple } = registrationMarks(registration, holder, spouses, false);
    const fetched = new Map();
    const fileOf = (address) => {
      if (!fetched.has(address)) {
        fetched.set(address, fetchFile(address, signal));
      }

      return fetched.get(address);
    };
    const read = () =>
      readFilled({
        holder,
        linked: couple ? spouses : [],
        vision,
        fileOf,
        signal,
      });
    const first = await read();
    // A value goes into a registration with nobody looking at it: the model has to read it twice,
    // each time on its own, and say the same
    const second = first.found.length > 0 ? await read() : first;
    const template = linkedTemplate(settings.body);
    const agreed = first.found.filter(
      (found) =>
        found.rule.into !== undefined &&
        Object.hasOwn(
          found.of === null ? settings.body : (template ?? {}),
          found.rule.into,
        ) &&
        isFoundAgain(found, second),
    );
    // The documents are read again here, and a model does not read a document the same way every
    // time: what goes in is only what a person saw before the go-ahead, the same field of the same
    // person, in blank or filled in as it was then
    const asked = ({ rule, of, corrects }) =>
      only === null ||
      only.some(
        (field) =>
          field.id === rule.id &&
          (field.of ?? null) === of &&
          Boolean(field.corrects) === Boolean(corrects),
      );
    const taken = agreed.filter(asked);
    const left = agreed.filter((found) => !asked(found));
    const fieldsOf = (items) => items.map(shownField);
    let saved = false;

    async function save() {
      if (saved || taken.length === 0) {
        throw new SourceError({
          message: "Não há nada a preencher nem a corrigir no cadastro.",
          action: "Nada foi mudado no sistema de origem.",
        });
      }

      saved = true;

      const written = new Map();

      for (const { rule, person, value } of taken) {
        written.set(person.record, {
          ...written.get(person.record),
          [rule.into]:
            rule.reads === "birth_date" && rule.shape
              ? shapeDate(value, "YYYY-MM-DD", rule.shape)
              : value,
        });
      }

      const sent = savedOf(settings.body, holder.record, links, written);
      const headers = settings.form ? await formToken(settings.form) : {};
      const encoded = encodeBody(settings.bodyFormat, sent);
      const text = await sendWrite(
        settings.path,
        {},
        { ...encoded, headers: { ...encoded.headers, ...headers } },
        "gravar o cadastro do cliente",
      );

      assertDone(settings, text, "gravou o cadastro do cliente", {
        masked: true,
      });

      const holderNow = await readPerson(found.document);
      const now = flatOf(
        savedOf(settings.body, holderNow.record, await readLinks(holderNow)),
      );
      const went = flatOf(sent);
      const changed = [...new Set([...went.keys(), ...now.keys()])].filter(
        (name) => labelKey(went.get(name)) !== labelKey(now.get(name)),
      );
      const names = flatNames(settings.body, holder.record, links);

      return {
        filled: fieldsOf(
          taken.filter(
            ({ rule, person }) =>
              !changed.includes(names.get(person.record)(rule.into)),
          ),
        ),
        // The names of the values, as the save calls them: never what is in them
        changed,
      };
    }

    return {
      person: "found",
      fields: fieldsOf(taken),
      left: fieldsOf(left),
      save,
    };
  }

  // Everybody linked to a registration, each with the line that links them and their own registration:
  // a save writes all of them back, the spouses and the others
  async function readLinks(holder) {
    const { linked } = registrationSettings().detail;
    const items = get(holder.record, linked.items);

    if (items === undefined) {
      throw unexpectedFields([linked.items]);
    }

    const lines = Array.isArray(items) ? items : [];

    if (
      lines.length > MAX_LINKED_SAVED ||
      lines.some((link) => isBlank(get(link, linked.document)))
    ) {
      throw new SourceError({
        message:
          "O cadastro tem pessoas vinculadas que o bot não consegue gravar de volta.",
        action:
          "Nada foi mudado no sistema de origem. Preencha pelo sistema de origem.",
      });
    }

    const links = [];

    for (const link of lines) {
      links.push({
        link,
        person: await readPerson(String(get(link, linked.document))),
      });
    }

    return links;
  }

  // The token of the form, as the header the save sends it back in
  async function formToken({ path, token }) {
    const page = await sendRead(
      path,
      {},
      { method: "GET" },
      "do formulário do cadastro",
    );
    const [, value] = new RegExp(token.pattern).exec(page) ?? [];

    if (!value) {
      throw new SourceError({
        message:
          "O formulário do cadastro veio sem o que a gravação precisa mandar de volta.",
        action: "Nada foi mudado no sistema de origem.",
      });
    }

    return { [token.header]: value };
  }

  // Approves the review of one contract
  async function approve(contractCode) {
    await writeJson(
      "approve",
      { contract: Number(contractCode) },
      { doing: "aprovar o contrato", done: "aprovou o contrato" },
    );
  }

  // Approves it with its pendência
  async function approveWithPending(contractCode) {
    await writeJson(
      "approveWithPending",
      { contract: Number(contractCode) },
      {
        doing: "aprovar o contrato com pendência",
        done: "aprovou o contrato com pendência",
      },
    );
  }

  // The review bot's steps (models/bot-attendance.js). Takes a contract awaiting review for the
  // robot's own account.
  async function take(contractCode) {
    await writeJson(
      "take",
      { contract: Number(contractCode) },
      { doing: "assumir o contrato", done: "assumiu o contrato" },
    );
  }

  // Gives a contract in review back to the queue: awaiting review, with no one
  async function release(contractCode) {
    await writeJson(
      "release",
      { contract: Number(contractCode) },
      {
        doing: "devolver o contrato para a fila",
        done: "devolveu o contrato para a fila",
      },
    );
  }

  // Writes a message in the contract's chat, in the name of the robot's account
  async function sendChatMessage(contractCode, text) {
    await writeJson(
      "chatMessage",
      { contract: Number(contractCode), text: String(text) },
      {
        doing: "escrever no chat do contrato",
        done: "escreveu no chat do contrato",
      },
    );
  }

  // Sends the contract to the ERP, which may take minutes: { existed }, true when the answer says the
  // contract was there already and only its link was made
  async function integrate(contractCode) {
    const settings = writeSettings("integrate");
    const text = await sendWrite(
      settings.path,
      {},
      encodeBody(
        settings.bodyFormat,
        fillTemplate(settings.body, { contract: Number(contractCode) }),
      ),
      "integrar o contrato",
    );
    assertDone(settings, text, "integrou o contrato");
    const message = get(parseJson(text), settings.message);

    return {
      existed:
        settings.existed !== undefined &&
        typeof message === "string" &&
        labelKey(message).includes(labelKey(settings.existed)),
    };
  }

  // The commission's first installment of a contract, as the ERP has it: { installment, row, source,
  // values }, or { installment: null } when there is none. Null when the contract is not in the ERP. A
  // contract may have more than one integration there (the sale and the commission apart): all of them
  // are looked at. The codes of the ERP stay in here.
  async function findInstallment(contractCode, cityCode) {
    const settings = writeSettings("bill");
    const { fields, integrations } = signatureSettings("signatureList");
    const contract = (await searchSignatureList(contractCode, cityCode)).find(
      (item) => Number(get(item, fields.code)) === Number(contractCode),
    );
    const listed = ((contract && get(contract, integrations.items)) ?? [])
      .map((integration) => ({
        integration,
        source: settings.sources.find(({ status }) =>
          status
            .map(String)
            .includes(String(get(integration, integrations.status))),
        ),
      }))
      .filter(({ source }) => source);

    if (listed.length === 0) {
      return null;
    }

    const found = [];

    for (const { integration, source } of listed) {
      const values = pickValues(source.values, integration);

      for (const item of await readInstallments(source, values)) {
        found.push({ ...item, source, values });
      }
    }

    const commission = new Set(settings.commission);

    return (
      found
        .filter(({ installment }) => commission.has(installment.type))
        .sort(
          (one, other) =>
            one.installment.due.localeCompare(other.installment.due) ||
            Number(one.installment.number) - Number(other.installment.number),
        )[0] ?? { installment: null }
    );
  }

  // [{ installment, row }]: what is kept of each installment and the row it came in
  async function readInstallments({ installments }, values) {
    const { installment: paths } = writeSettings("bill");
    const answer = parseJson(
      await sendRead(
        installments.path,
        {},
        encodeBody(
          installments.bodyFormat,
          fillTemplate(installments.body, values),
        ),
        "das parcelas do contrato",
      ),
    );

    if (!Array.isArray(answer)) {
      throw new SourceError({
        message: "O sistema de origem não devolveu as parcelas do contrato.",
        action: "Tente de novo daqui a pouco.",
      });
    }

    const parsed = installmentsSchema.safeParse(
      answer.map((item) => ({
        number: get(item, paths.number),
        type: get(item, paths.type) ?? null,
        amount: get(item, paths.amount),
        due: get(item, paths.due),
        bill: get(item, paths.bill),
      })),
    );

    if (!parsed.success) {
      throw unexpectedFormat(parsed.error);
    }

    return parsed.data.map((installment, index) => ({
      installment,
      row: answer[index],
    }));
  }

  // What the calls of the bill take from the installment, next to what they take from the integration
  function billValues({ values, installment, row }) {
    return {
      ...values,
      // A field the ERP left empty goes as "-", as the source's own screen sends it
      ...pickValues(writeSettings("bill").installment.values, row, "-"),
      number: installment.number,
      type: installment.type,
      amount: installment.amount.toLocaleString("pt-BR", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }),
      bill: installment.bill,
    };
  }

  // The installment the bill is of, for a person to see before it is issued: { integrated,
  // installment: { number, type, amount, due, issued } }, with installment null when there is none
  async function readBill(contractCode, cityCode) {
    const found = await findInstallment(contractCode, cityCode);

    if (!found?.installment) {
      return { integrated: found !== null, installment: null };
    }

    const { bill, ...installment } = found.installment;

    return {
      integrated: true,
      installment: { ...installment, issued: bill !== null },
    };
  }

  // Issues the bill of the commission's first installment, only if it is still the one a person saw
  // (expected, as readBill gave it). Gives { already }, true when it had a bill.
  async function issueBill(contractCode, cityCode, expected) {
    const found = await findInstallment(contractCode, cityCode);
    const installment = found?.installment ?? null;

    if (
      !installment ||
      ["number", "type", "amount", "due"].some(
        (key) => installment[key] !== expected[key],
      )
    ) {
      throw new SourceError({
        message:
          "A parcela da corretagem mudou no ERP desde que foi mostrada. Nenhum boleto foi gerado.",
        action: "Veja a parcela de novo antes de gerar o boleto.",
      });
    }

    if (installment.bill !== null) {
      return { already: true };
    }

    const { issue } = found.source;
    const answer = parseJson(
      await sendWrite(
        issue.path,
        {},
        encodeBody(
          issue.bodyFormat,
          fillTemplate(issue.body, billValues(found)),
        ),
        "gerar o boleto",
      ),
    );
    const made = get(answer, issue.success);

    if (!made || made.length === 0) {
      const reason = issue.message ? get(answer, issue.message) : null;

      throw new SourceError({
        message:
          typeof reason === "string" && reason.trim() !== ""
            ? `O sistema de origem não gerou o boleto: ${reason.trim().slice(0, DESCRIPTION_MAX_LENGTH)}`
            : "O sistema de origem não gerou o boleto.",
        action: "Confira as parcelas do contrato no sistema de origem.",
      });
    }

    return { already: false };
  }

  // The bill of the commission's first installment as a PDF, in memory: it is never saved nor logged
  async function readBillFile(contractCode, cityCode) {
    const found = await findInstallment(contractCode, cityCode);

    if (!found?.installment?.bill) {
      throw new SourceError({
        message: "O ERP ainda não mostra o boleto desta parcela.",
        action: "Tente mandar de novo daqui a pouco.",
      });
    }

    const { file } = writeSettings("bill");
    const text = await sendRead(
      file.path,
      {},
      encodeBody(file.bodyFormat, fillTemplate(file.body, billValues(found))),
      "do boleto",
    );
    const content = Buffer.from(plainAnswer(text), "base64");

    if (content.subarray(0, 5).toString("latin1") !== "%PDF-") {
      throw new SourceError({
        message: "O sistema de origem não devolveu o PDF do boleto.",
        action: "Tente mandar de novo daqui a pouco.",
      });
    }

    if (content.length > MAX_CHAT_FILE_BYTES) {
      throw new SourceError({
        message: "O PDF do boleto passa do tamanho que o chat aceita.",
        action: "Mande o boleto pelo sistema de origem.",
      });
    }

    return content;
  }

  // Writes a message in the contract's chat with the bill attached
  async function sendChatBill(contractCode, text, content) {
    await writeJson(
      "chatMessage",
      { contract: Number(contractCode), text: String(text) },
      {
        doing: "mandar o boleto no chat do contrato",
        done: "mandou o boleto no chat do contrato",
        file: { content, name: "boleto.pdf", type: "application/pdf" },
      },
    );
  }

  // Who may receive a contract awaiting review: the review team's attendants, with only their code,
  // name and whether they are online, online first and then by name. "distributable" is false for the
  // people of SOURCE_DISTRIBUTION_EXCLUDED, whom a distribution never gives a contract to.
  async function readAttendants(contractCode) {
    const settings = writeSettings("assign").attendants;
    const answer = parseJson(
      await sendRead(
        settings.path,
        {},
        encodeBody(
          settings.bodyFormat,
          fillTemplate(settings.body, { contract: Number(contractCode) }),
        ),
        "de quem pode receber o contrato",
      ),
    );
    const items =
      answer === undefined ? undefined : get(answer, settings.items);

    if (!Array.isArray(items)) {
      throw unexpectedFields([settings.items]);
    }

    const { code, name, online, attendant } = settings.fields;
    const parsed = attendantsSchema.safeParse(
      items.map((item) => ({
        code: get(item, code),
        name: get(item, name),
        online: online ? (get(item, online) ?? false) : false,
        attendant: attendant ? (get(item, attendant) ?? false) : true,
      })),
    );

    if (!parsed.success) {
      throw unexpectedFormat(parsed.error);
    }

    return parsed.data
      .filter((person) => person.attendant)
      .map(({ code: personCode, name: personName, online: isOnline }) => ({
        code: personCode,
        name: personName,
        online: isOnline,
        distributable: !isListed(distributionExcluded, personName),
      }))
      .sort(
        (first, second) =>
          Number(second.online) - Number(first.online) ||
          first.name.localeCompare(second.name, "pt-BR"),
      );
  }

  // How many contracts each person may have in review at once and the review teams they are in:
  // { general, people: [{ code, limit, teams }] }. A person who comes in more than one row becomes
  // one; "limit" is null for whoever has none of their own. Everything else in each row, the person's
  // whole record, is dropped here.
  async function readReviewLimits() {
    const settings = writeSettings("assign").limits;

    if (!settings) {
      throw new SourceError({
        message:
          "O perfil do sistema de origem não tem a consulta dos limites de conferência.",
      });
    }

    const answer = parseJson(
      await sendRead(
        settings.path,
        {},
        encodeBody(settings.bodyFormat, settings.body),
        "dos limites de conferência",
      ),
    );
    const items =
      answer === undefined ? undefined : get(answer, settings.items);

    if (!Array.isArray(items)) {
      throw unexpectedFields([settings.items]);
    }

    const { code, limit, teams } = settings.fields;
    const parsed = reviewLimitsSchema.safeParse(
      items.map((item) => {
        const listed = teams ? (get(item, teams.items) ?? []) : [];

        return {
          code: get(item, code),
          limit: get(item, limit) ?? null,
          teams: Array.isArray(listed)
            ? listed.map((team) => get(team, teams.name))
            : listed,
        };
      }),
    );
    const general = reviewLimit.safeParse(
      settings.general ? (get(answer, settings.general) ?? null) : null,
    );

    if (!parsed.success) {
      throw unexpectedFormat(parsed.error);
    }

    if (!general.success) {
      throw unexpectedFields([settings.general]);
    }

    const people = new Map();

    for (const row of parsed.data) {
      const person = people.get(row.code) ?? {
        code: row.code,
        limit: null,
        teams: [],
      };

      person.limit ??= row.limit;
      person.teams.push(
        ...row.teams.filter((team) => !person.teams.includes(team)),
      );
      people.set(row.code, person);
    }

    return {
      general: general.data,
      people: [...people.values()].map((person) => ({
        ...person,
        teams: person.teams.sort((first, second) =>
          first.localeCompare(second, "pt-BR"),
        ),
      })),
    };
  }

  // Gives the contract to the attendant of that code
  async function assign(contractCode, attendantCode) {
    await writeJson(
      "assign",
      { contract: Number(contractCode), attendant: Number(attendantCode) },
      {
        doing: "direcionar o atendimento",
        done: "direcionou o atendimento",
      },
    );
  }

  // Cancels the signature request of that code. Once.
  async function cancelSignature(requestCode) {
    const settings = writeSettings("cancelSignature");
    const text = await sendWrite(
      settings.path,
      {},
      encodeBody(
        settings.bodyFormat,
        fillTemplate(settings.body, { request: Number(requestCode) }),
      ),
      "cancelar o pedido de assinatura",
    );

    if (settings.success && plainAnswer(text) !== settings.success) {
      throw new SourceError({
        message: "O sistema de origem não confirmou o cancelamento.",
        action:
          "Confira o pedido na tela de propostas do sistema de origem antes de pedir de novo.",
      });
    }
  }

  // What sending a contract to be signed needs, read without changing anything: the one document of
  // the sale that can be signed and has no request yet, and the signers the source marks for it. Only
  // codes and orders leave it; the signers' names and e-mails stay behind.
  async function prepareSignature(contractCode) {
    const settings = writeSettings("collectSignature");
    const contract = Number(contractCode);
    const sale = parseJson(
      await sendRead(
        settings.documents.path,
        { contract },
        { method: "GET" },
        "dos documentos da venda",
      ),
    );
    const documents = get(sale, settings.documents.items);
    const requests = get(sale, settings.documents.requests) ?? [];

    if (!Array.isArray(documents) || !Array.isArray(requests)) {
      throw unexpectedFields([
        settings.documents.items,
        settings.documents.requests,
      ]);
    }

    if (requests.length > 0) {
      return {
        ready: false,
        reason: "O contrato já tem pedido de assinatura.",
      };
    }

    const { code, signable } = settings.documents.fields;
    const parsed = saleDocumentsSchema.safeParse(
      documents.map((document) => ({
        code: get(document, code),
        signable: get(document, signable),
      })),
    );

    if (!parsed.success) {
      throw unexpectedFormat(parsed.error);
    }

    const candidates = parsed.data.filter((document) => document.signable);

    if (candidates.length !== 1) {
      return {
        ready: false,
        reason:
          candidates.length === 0
            ? "Nenhum documento da venda aceita assinatura digital."
            : "A venda tem mais de um documento para assinar: mande pelo sistema de origem.",
      };
    }

    const document = candidates[0].code;
    const page = cheerio.load(
      await sendRead(
        settings.signers.path,
        {},
        encodeBody(
          settings.signers.bodyFormat,
          fillTemplate(settings.signers.body, { contract, document }),
        ),
        "dos signatários",
      ),
    );

    if (page(settings.signers.page).length === 0) {
      throw unexpectedFields([settings.signers.page]);
    }

    const signers = page(settings.signers.signer)
      .toArray()
      .filter((input) => page(input).attr("checked") !== undefined)
      .map((input) => page(input).attr(settings.signers.order));

    if (signers.length === 0) {
      return {
        ready: false,
        reason: "O sistema de origem não marcou nenhum signatário.",
      };
    }

    const withoutEmail = signers.filter(
      (order) =>
        !EMAIL.test(
          String(
            page(settings.signers.email.replaceAll("{order}", order)).val() ??
              "",
          ).trim(),
        ),
    );

    if (withoutEmail.length > 0) {
      return {
        ready: false,
        reason:
          "Um signatário marcado está sem e-mail válido no cadastro: corrija no sistema de origem.",
      };
    }

    return {
      ready: true,
      document,
      signers: signers.map(Number).sort((first, second) => first - second),
    };
  }

  // Sends the document to be signed by the signers prepareSignature found. Once.
  async function startSignature(contractCode, { document, signers }) {
    const settings = writeSettings("collectSignature");
    const text = await sendWrite(
      settings.start.path,
      {},
      encodeBody(
        settings.start.bodyFormat,
        fillTemplate(settings.start.body, {
          contract: Number(contractCode),
          document,
          signers,
        }),
      ),
      "mandar o contrato para assinatura",
    );

    // Anything but the expected answer is a message for the screen, which may name a signer: it stays
    // behind
    if (plainAnswer(text) !== settings.start.success) {
      throw new SourceError({
        message: "O sistema de origem não confirmou o pedido de assinatura.",
        action:
          "Confira o contrato na tela de propostas do sistema de origem antes de pedir de novo.",
      });
    }
  }

  // Where the form of the review takes each thing to fix: [{ tab, field, label, text }], in the order
  // of the tabs. What goes in the same field is said in one comment, while it fits ("maxLength" of the
  // comment in the profile): past that another comment is made on the field, and nothing is cut.
  // items: [{ keys, text }], the keys from the most exact name of the thing to the least. Nothing is
  // asked of the source system.
  function placeComments(items) {
    const settings = writeSettings("sendBack");
    const limit = settings.comment.maxLength ?? DESCRIPTION_MAX_LENGTH;
    const comments = [];

    for (const { keys, text } of items) {
      const place =
        keys.map((key) => settings.places[key]).find(Boolean) ?? settings.other;
      const open = comments.findLast(
        (comment) =>
          comment.tab === place.tab &&
          comment.field === place.field &&
          comment.text.length + 1 + text.length <= limit,
      );

      if (open) {
        open.text = `${open.text} ${text}`;
      } else {
        comments.push({ ...place, text });
      }
    }

    // The sort keeps the order of the comments of a tab
    return comments.sort(
      (first, second) =>
        settings.tabs.indexOf(first.tab) - settings.tabs.indexOf(second.tab),
    );
  }

  // The review of a contract as its form shows it: only the state, how many verdicts and comments it
  // has and whether it may go back to the broker
  async function readReviewState(contractCode) {
    const { state } = writeSettings("sendBack");
    const answer = parseJson(
      await sendRead(
        state.path,
        {},
        encodeBody(
          state.bodyFormat,
          fillTemplate(state.body, { contract: Number(contractCode) }),
        ),
        "da conferência do contrato",
      ),
    );
    const status = get(answer, state.fields.status);
    const verdicts = get(answer, state.fields.verdicts);
    const comments = get(answer, state.fields.comments);

    if (
      status === undefined ||
      status === null ||
      !Array.isArray(verdicts) ||
      !Array.isArray(comments)
    ) {
      throw unexpectedFields([
        state.fields.status,
        state.fields.verdicts,
        state.fields.comments,
      ]);
    }

    return {
      open: state.open.includes(status),
      verdicts: verdicts.length,
      comments: comments.length,
      ready: get(answer, state.fields.ready) === true,
    };
  }

  // Whether the review is as the bot has to find it before sending the contract back: open, and with
  // nothing decided on its form yet. A read.
  async function prepareSendBack(contractCode) {
    writeSettings("chatMessage");
    const state = await readReviewState(contractCode);

    if (!state.open) {
      return {
        ready: false,
        reason: "A conferência do contrato não está aberta. Nada foi mudado.",
      };
    }

    if (state.verdicts > 0 || state.comments > 0) {
      return {
        ready: false,
        reason:
          "A conferência do contrato já tem parecer ou comentário de alguém: termine pelo sistema de origem. Nada foi mudado.",
      };
    }

    return { ready: true };
  }

  // Sends the contract back to its broker with what is to fix. comments: what placeComments gave;
  // text: the message that goes in the chat after the requests. Several short writes, each one answered
  // before the next: the tabs with something to fix are refused, each comment is written and its
  // correction request opened in the chat, the other tabs are approved, the message goes and the
  // contract returns. The first write that fails stops it, and nothing is tried again.
  async function sendBack(contractCode, { comments, text }) {
    const settings = writeSettings("sendBack");
    const contract = Number(contractCode);
    const refused = new Set(comments.map(({ tab }) => tab));
    const write = async (part, values, doing, done) => {
      const answer = await sendWrite(
        part.path,
        {},
        encodeBody(part.bodyFormat, fillTemplate(part.body, values)),
        doing,
      );

      assertDone(part, answer, done, { masked: true });
      return parseJson(answer);
    };

    for (const tab of settings.tabs.filter((code) => refused.has(code))) {
      await write(
        settings.verdict,
        { contract, tab, verdict: settings.verdict.refused },
        "recusar uma aba da conferência",
        "recusou a aba da conferência",
      );

      for (const comment of comments.filter((item) => item.tab === tab)) {
        const index = get(
          await write(
            settings.comment,
            { contract, tab, field: comment.field, text: comment.text },
            "comentar na conferência",
            "comentou na conferência",
          ),
          settings.comment.index,
        );

        if (index === undefined || index === null) {
          throw unexpectedFields([settings.comment.index]);
        }

        const values = {
          contract,
          label: comment.label,
          text: comment.text,
          index,
        };

        await write(
          settings.request,
          {
            ...values,
            ...(settings.request.payload && {
              payload: JSON.stringify(
                fillTemplate(settings.request.payload, values),
              ),
            }),
          },
          "abrir a solicitação de correção no chat",
          "abriu a solicitação de correção no chat",
        );
      }
    }

    for (const tab of settings.tabs.filter((code) => !refused.has(code))) {
      await write(
        settings.verdict,
        { contract, tab, verdict: settings.verdict.approved },
        "aprovar uma aba da conferência",
        "aprovou a aba da conferência",
      );
    }

    if (!(await readReviewState(contract)).ready) {
      throw new SourceError({
        message:
          "O sistema de origem não liberou a devolução ao corretor depois dos pareceres.",
        action: "Confira a conferência do contrato no sistema de origem.",
      });
    }

    await sendChatMessage(contract, text);
    await write(
      settings.send,
      { contract },
      "devolver o contrato ao corretor",
      "devolveu o contrato ao corretor",
    );
  }

  await signIn();

  return {
    cities,
    // Whether a broker of that name is one of SOURCE_IGNORED_BROKERS, whose contracts are left out
    ignoresBroker,
    timeZone: profile.timeZone,
    pauseMs,
    readsChat: Boolean(profile.chatHistory),
    readsNotifications: Boolean(profile.notifications),
    readsIntegration: Boolean(profile.signatureList?.integrations),
    readsRegistration: Boolean(profile.registration),
    // Changes when the profile changes what the registration has to have: the audit starts over
    registrationVersion: profile.registration
      ? registrationVersionOf(profile.registration)
      : null,
    readContracts,
    readStatus,
    pagesOf,
    findContract,
    readSignatureRequests,
    findSignatureRequests,
    readSignatureDetail,
    readChat,
    readNotifications,
    readIntegration,
    readRegistration,
    planFill,
    // Whether this worker may change contracts: SOURCE_WRITES=on and the calls in the profile
    writes: {
      approve: Boolean(writes?.approve),
      approveWithPending: Boolean(writes?.approveWithPending),
      assign: Boolean(writes?.assign),
      // The limits of contracts in review at once, read with the list of who may receive a contract
      reviewLimits: Boolean(writes?.assign?.limits),
      collectSignature: Boolean(writes?.collectSignature),
      cancelSignature: Boolean(writes?.cancelSignature),
      take: Boolean(writes?.take),
      release: Boolean(writes?.release),
      chatMessage: Boolean(writes?.chatMessage),
      // Sending a contract back to its broker ends with a message in the chat
      sendBack: Boolean(writes?.sendBack && writes.chatMessage),
      integrate: Boolean(writes?.integrate),
      // Filling a registration in takes the save and what a document may fill in
      registration: Boolean(
        writes?.registration && profile.registration?.detail.fill,
      ),
      // The bill takes three things of the profile: its calls, a chat that takes a file and where the
      // contract is in the ERP
      bill: Boolean(
        writes?.bill &&
        writes.chatMessage?.file &&
        profile.signatureList?.integrations,
      ),
    },
    approve,
    approveWithPending,
    take,
    release,
    sendChatMessage,
    integrate,
    readBill,
    issueBill,
    readBillFile,
    sendChatBill,
    readAttendants,
    readReviewLimits,
    assign,
    prepareSignature,
    startSignature,
    cancelSignature,
    placeComments,
    prepareSendBack,
    sendBack,
  };
}

// Whether a registration is a company's, by the field the profile names
function isCompany(record, { company }) {
  return (
    company !== undefined &&
    company.values.includes(String(requireField(record, company.field)))
  );
}

// The documents of the people linked to a registration whose own registration is read too: a
// person's spouses, a company's representatives
function linkedDocuments(record, { detail }, company) {
  const kinds = company
    ? detail.company.representativeKinds
    : (detail.linked?.spouseKinds ?? []);

  if (!detail.linked || kinds.length === 0) {
    return [];
  }

  const linked = get(record, detail.linked.items);

  if (linked === undefined) {
    throw unexpectedFields([detail.linked.items]);
  }

  return (Array.isArray(linked) ? linked : [])
    .filter((person) => kinds.includes(String(get(person, detail.linked.kind))))
    .map((person) => get(person, detail.linked.document))
    .filter((document) => !isBlank(document))
    .map(String)
    .slice(0, MAX_LINKED);
}

// What the audit needs of a registration, and nothing else: no value of any field, only whether it is
// filled in, how many there are of something, and which document is not attached. A field the profile
// names and the answer does not have at all means the system changed, and stops the reading: every
// client would look incomplete otherwise. linked: the registrations of the person's spouses or of the
// company's representatives.
function registrationMarks({ detail, attachments }, holder, linked, company) {
  const { record, kinds } = holder;
  const blankOf = (fields, from) =>
    fields
      .filter(({ field, blankValues }) => {
        const value = requireField(from, field);
        return isBlank(value) || blankValues.includes(String(value));
      })
      .map(({ id, label }) => ({ id, label }));

  // A company has no marital status, and none of a person's fields
  const status = company ? null : maritalStatusOf(record, detail.maritalStatus);
  const couple = COUPLE_STATUSES.has(status);
  const marks = {
    company,
    blank: blankOf(company ? detail.company.required : detail.required, record),
    couple,
    coupleBlank: couple
      ? blankOf(detail.maritalStatus.coupleRequired, record)
      : [],
    spouse: null,
    representative: null,
    secondAddress: null,
    secondAddressLacks: [],
    phones: null,
    referenceContacts: null,
    minimumReferences: null,
    invalidEmail: false,
    attachments: kinds.length,
    missingAttachments: [],
  };

  if (couple && detail.linked) {
    marks.spouse = {
      linked: linked.length > 0,
      blank: uniqueById(
        linked.flatMap((spouse) =>
          blankOf(detail.linked.spouseRequired, spouse.record),
        ),
      ),
    };
  }

  if (
    company &&
    detail.linked &&
    detail.company.representativeKinds.length > 0
  ) {
    marks.representative = { linked: linked.length > 0 };
  }

  if (detail.secondAddress) {
    const { fields, sameAs } = detail.secondAddress;
    const blank = fields.filter((entry) =>
      isBlank(requireField(record, entry.field ?? entry)),
    );

    if (blank.length === fields.length) {
      marks.secondAddress = "blank";
    } else if (blank.length > 0) {
      marks.secondAddress = "partial";
      marks.secondAddressLacks = blank.flatMap(({ label }) => label ?? []);
    } else {
      marks.secondAddress =
        sameAs.length > 0 &&
        sameAs.every(
          ([second, first]) =>
            labelKey(requireField(record, second)) ===
            labelKey(requireField(record, first)),
        )
          ? "same"
          : "complete";
    }
  }

  if (detail.phones) {
    const phones = requireField(record, detail.phones.items);
    const list = Array.isArray(phones) ? phones : [];
    const references = list.filter((phone) =>
      detail.phones.referenceTypes.includes(
        String(get(phone, detail.phones.type)),
      ),
    ).length;

    marks.phones = list.length;
    marks.referenceContacts =
      references + Math.max(0, list.length - references - 1);
    marks.minimumReferences = detail.phones.minimumReferences;
  }

  if (detail.email) {
    const email = requireField(record, detail.email);
    marks.invalidEmail = !isBlank(email) && !EMAIL.test(String(email).trim());
  }

  // A person's documents follow the marital status; a company has a list of its own. inLinked: the
  // kinds that also count in a spouse's or a representative's own registration.
  const asked = company
    ? detail.company.attachments.map(({ inRepresentative, ...rule }) => ({
        ...rule,
        inLinked: inRepresentative,
      }))
    : attachments.required
        .filter(({ when }) => when === undefined || when.includes(status))
        .map(({ inSpouse, ...rule }) => ({ ...rule, inLinked: inSpouse }));
  const linkedKinds = linked.flatMap((person) => person.kinds);
  const attached = asked.filter(({ anyOf }) =>
    kinds.some((kind) => anyOf.includes(kind)),
  );
  // An attachment to spare may be the missing document under the wrong type: a second one of a
  // kind, or one of a kind nothing asks for
  const spare = kinds.length > attached.length;

  marks.missingAttachments = asked
    .filter(
      (rule) =>
        !attached.includes(rule) &&
        !linkedKinds.some((kind) => rule.inLinked.includes(kind)),
    )
    .map(({ id, label, anyOf, inLinked }) => ({
      id,
      label,
      kinds: anyOf,
      inLinked,
      // It may be under the wrong type in the other registration too
      certain: !spare && !(inLinked.length > 0 && linkedKinds.length > 0),
    }));

  return marks;
}

// What of the registration is set against the documents: compare(pages) gives one
// { id, label, of, kinds, inLinked, state } for each field filled in, with nothing read for a start.
// Of a company, its own fields and its representatives' ("of"), and the documents of both may be in
// either registration (inLinked); of a person, the client's fields and files alone.
function comparisonOf({ detail }, holder, linked, company) {
  const fieldsOf = ({ record }, fields = []) =>
    fields.map((field) => ({
      ...field,
      value: requireField(record, field.field),
    }));
  const subjects = company
    ? [
        { fields: fieldsOf(holder, detail.company.compare), of: null },
        ...linked.map((person) => ({
          fields: fieldsOf(person, detail.compare),
          of: "representative",
        })),
      ]
    : [{ fields: fieldsOf(holder, detail.compare), of: null }];
  const everyone = [
    ...subjects.map(({ fields }) => fields),
    ...(company
      ? []
      : linked.map((person) => fieldsOf(person, detail.compare))),
  ];
  const valuesOf = (types, except) =>
    everyone
      .filter((fields) => fields !== except)
      .flat()
      .filter(({ type, value }) => types.includes(type) && !isBlank(value))
      .map(({ value }) => value);

  return {
    compare: (pages) =>
      subjects.flatMap(({ fields, of }) =>
        documentFields
          .compare(fields, pages, {
            names: valuesOf(["name", "parent"], fields),
            numbers: valuesOf(["number", "taxpayer"], fields),
          })
          .map((result) => ({
            ...result,
            of,
            kinds: fields.find(({ id }) => id === result.id).kinds,
            inLinked: company,
          })),
      ),
  };
}

// A value the body of a save leaves out ("omit")
const OMITTED = Symbol("omitted");

// The body of a save, made of a registration: template is writes.registration.body, links are the
// people linked to it ({ link, person }) and written, the values to put in the place of what a
// registration has, by the record they are of. A field the template names and the registration does not
// have means the system changed, and stops the save before anything is sent.
function savedOf(template, record, links, written = new Map()) {
  const valueOf = (node, person, link) => {
    if ("value" in node) {
      return node.value;
    }

    if ("link" in node) {
      return get(link, node.link) ?? "";
    }

    // The registration being saved, from inside a person linked to it
    const from = node.of === "holder" ? record : person;

    if ("each" in node) {
      const items = requireField(from, node.each);

      return (Array.isArray(items) ? items : []).map((item) =>
        bodyOf(node.item, item, link),
      );
    }

    if ("list" in node) {
      return node.list.map((item) => bodyOf(item, person, link));
    }

    if ("linked" in node) {
      return links.map(({ link: line, person: linked }) => ({
        ...bodyOf(node.linked, linked.record, line),
        ...written.get(linked.record),
      }));
    }

    const value = requireField(from, node.from);

    if (isBlank(value) || node.blank?.includes(String(value))) {
      return node.omit ? OMITTED : (node.or ?? "");
    }

    if (node.map) {
      return node.map[String(value)] ?? node.or ?? "";
    }

    if (node.date) {
      return shapeDate(String(value), ...node.date);
    }

    if (node.as === "digits") {
      return String(value).replace(/\D/g, "");
    }

    return node.as === "upper" ? String(value).toUpperCase() : value;
  };
  const bodyOf = (items, person, link) =>
    Object.fromEntries(
      Object.entries(items)
        .map(([key, node]) => [key, valueOf(node, person, link)])
        .filter(([, value]) => value !== OMITTED),
    );

  return { ...bodyOf(template, record, null), ...written.get(record) };
}

// What a save writes of each person linked to a registration, or null when it writes none
function linkedTemplate(template) {
  return (
    Object.values(template).find((node) => "linked" in node)?.linked ?? null
  );
}

// The name each value of a person has in the save, as the form sends it: "Mother" for the client's,
// "Linked[0][Mother]" for the first person linked. By the record of the person.
function flatNames(template, record, links) {
  const [list] =
    Object.entries(template).find(([, node]) => "linked" in node) ?? [];

  return new Map([
    [record, (key) => key],
    ...links.map(({ person }, index) => [
      person.record,
      (key) => `${list}[${index}][${key}]`,
    ]),
  ]);
}

// Each value of a body by the name the form gives it
function flatOf(body) {
  return new Map(formFields(body));
}

// A date written in one shape, in another: "01/02/1990" from DD/MM/YYYY to YYYY-MM-DD is "1990-02-01".
// One that is not in the shape it is said to be stops the save: it would go wrong.
function shapeDate(text, from, to) {
  const parts = from.split(/[/.-]/);
  const read = new RegExp(
    `^${from.replace(/DD|MM/g, "(\\d{2})").replace("YYYY", "(\\d{4})")}`,
  ).exec(text.trim());

  if (!read) {
    throw unexpectedFields(["(data)"]);
  }

  const values = Object.fromEntries(
    parts.map((part, index) => [part, read[index + 1]]),
  );

  return to.replace(/DD|MM|YYYY/g, (part) => values[part]);
}

// A field a document shows, as it leaves the connector: which field, whose, the kind of the document and
// whether the registration has something else there. Never what the document says.
function shownField({ rule, of, from, corrects }) {
  return {
    id: rule.id,
    label: rule.label,
    of,
    from,
    ...(corrects && { corrects: true }),
  };
}

// Whether another reading of the same documents found the same value for the same field of the same
// person
function isFoundAgain({ person, rule, value }, { found }) {
  return found.some(
    (again) =>
      again.person === person && again.rule === rule && again.value === value,
  );
}

// What the model read that is about the person of a registration. A document that prints a CPF is of who
// has that CPF, whatever the spelling of the name: the registration may have it wrong, and a marriage
// may have changed it. Still, the two names have to look like one person's, so that a CPF read next to
// the wrong person of a certificate gives nobody a name. A document that prints no CPF, as most
// certificates, is of who has the name it prints, before or after the marriage: the name of the
// registration or one that a document with the person's CPF prints.
function documentsOf(printed, record, { name, taxpayer }) {
  const kept = requireField(record, name);
  const own = taxpayer ? requireField(record, taxpayer) : null;
  const namesIn = (document) =>
    [document.name, document.married_name].filter((text) => !isBlank(text));
  const tellsNumber = (document) =>
    !isBlank(own) && !isBlank(document.taxpayer_number);
  const proven = printed.filter(
    (document) =>
      tellsNumber(document) &&
      documentFields.sameNumber(document.taxpayer_number, own) &&
      namesIn(document).some((text) =>
        documentFields.resemblesName(text, kept),
      ),
  );
  const known = [kept, ...proven.flatMap(namesIn)];

  return printed.filter(
    (document) =>
      proven.includes(document) ||
      (!tellsNumber(document) &&
        namesIn(document).some((text) =>
          known.some((other) => documentFields.sameName(text, other)),
        )),
  );
}

// A page as the comparison takes it: its kind by its words or, when they do not tell, by the type the
// file was sent under
function pageOf({ number, text, sure }, { filedAs }, recognize) {
  const kind = recognizePage(text, recognize);

  return { number, text, sure, kind: kind ?? filedAs, known: kind !== null };
}

function kindsOf(pages) {
  return [
    ...new Set(pages.filter(({ known }) => known).map(({ kind }) => kind)),
  ];
}

// Whether the pages read tell everything a file holds. Of a file read whole, every page is recognized.
// Of a long one, read at its two ends, both ends are of the same document, and so is what is between
// them: twenty pages of articles of association are not a proof of address.
function isSettled({ complete, pageCount }, pages) {
  if (complete) {
    return pages.every(({ known }) => known);
  }

  const known = pages.filter((page) => page.known);

  return (
    kindsOf(pages).length === 1 &&
    known.some(({ number }) => number <= pageCount / 2) &&
    known.some(({ number }) => number > pageCount / 2)
  );
}

// The attachments sent under the type of a document they do not hold, each pair of types once:
// { filed_as, holds }. Only of a file told to its last page, or the document may be in the page nobody
// recognized. A person's own papers count as one ("CPF" for an identity card), and so do a
// marriage certificate and what is annotated on it.
const SAME_PAPERS = new Map([
  ["tax_id", "identity"],
  ["spouse_identity", "identity"],
  ["annotation", "marriage_certificate"],
]);

function misfiledAmong(files) {
  const papersOf = (kind) => SAME_PAPERS.get(kind) ?? kind;
  const misfiled = files
    .filter(
      ({ filedAs, kinds, settled }) =>
        settled &&
        filedAs !== "other" &&
        kinds.some((kind) => kind !== "other") &&
        !kinds.map(papersOf).includes(papersOf(filedAs)),
    )
    .map(({ filedAs, kinds }) => ({
      filed_as: filedAs,
      holds: kinds.filter((kind) => kind !== "other").sort(),
    }));

  return [
    ...new Map(misfiled.map((file) => [JSON.stringify(file), file])).values(),
  ];
}

// How the attached documents are read is left out: it changes only what is said of a registration with
// a document missing, and that one is read again in every run. So are a company's rules, past the field
// that tells a company: a company's registration is read again in every run too (models/audit.js),
// and a change in them leaves alone every person's. The keys keep their order, so a profile that
// changes nothing else keeps its version.
function registrationVersionOf(registration) {
  const { file, recognize, ...attachments } = registration.attachments;
  void file;
  void recognize;
  const detail = Object.fromEntries(
    Object.entries(registration.detail)
      .filter(([key]) => key !== "fill")
      .map(([key, value]) =>
        key === "company" && value
          ? [key, { field: value.field, values: value.values }]
          : [key, value],
      ),
  );

  return createHash("sha256")
    .update(JSON.stringify({ ...registration, detail, attachments }))
    .digest("hex")
    .slice(0, 8);
}

// What is still missing once attachments were read: files has { kinds, settled, linked } of every
// attachment, the ones not read among them. A document found in a file, whatever the type of the file, is
// not missing. One not found is certainly missing when it already was by the types, or when every file it
// may be in was read and recognized as something else; with a file unread or not recognized, it may be
// there. A document that counts in the registration of somebody linked to the client (inLinked) may be in
// the files of both. A rule about a kind no word recognizes and the model does not tell (whose document
// it is, for one) stays as the types left it.
function settleMissing(missing, files, recognize, seenKinds = []) {
  const recognizable = new Set([
    ...recognize.map(({ kind }) => kind),
    ...seenKinds,
  ]);
  const holds = (rule, file) =>
    file.kinds.some((kind) =>
      (file.linked ? rule.inLinked : rule.kinds).includes(kind),
    );

  return {
    missingAttachments: missing
      .filter((rule) => !files.some((file) => holds(rule, file)))
      .map((rule) => ({
        ...rule,
        certain:
          rule.certain ||
          (rule.kinds.every((kind) => recognizable.has(kind)) &&
            files
              .filter((file) => !file.linked || rule.inLinked.length > 0)
              .every(({ settled }) => settled)),
      })),
  };
}

// The kind of document of one page, by its words: the first rule of the profile it satisfies, or null
function recognizePage(text, rules) {
  const words = ` ${wordsOf(text)} `;
  const has = (word) => words.includes(` ${wordsOf(word)} `);

  for (const { kind, anyOf, support, minimum } of rules) {
    const main = anyOf.filter(has).length;

    if (main > 0 && main + support.filter(has).length >= minimum) {
      return kind;
    }
  }

  return null;
}

// The letters of a text in capitals and without accents, one space between words: "N.º 12 - Água"
// becomes "N O AGUA"
function wordsOf(text) {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toUpperCase()
    .replace(/[^A-Z]+/g, " ")
    .trim();
}

// The person's marital status in the app's words: null when blank or when the profile does not read
// it, "unknown" when no pattern of the profile matches
function maritalStatusOf(record, settings) {
  if (!settings) {
    return null;
  }

  const value = requireField(record, settings.field);

  if (isBlank(value)) {
    return null;
  }

  const key = labelKey(value);

  return (
    settings.statuses.find(({ pattern: source }) =>
      new RegExp(source).test(key),
    )?.status ?? "unknown"
  );
}

function requireField(record, field) {
  const value = get(record, field);

  if (value === undefined) {
    throw unexpectedFields([field]);
  }

  return value;
}

function isBlank(value) {
  return (
    value === null ||
    value === undefined ||
    (typeof value === "string" && value.trim() === "") ||
    (Array.isArray(value) && value.length === 0)
  );
}

function uniqueById(items) {
  return [...new Map(items.map((item) => [item.id, item])).values()];
}

// "Missing:" then "1 - Proof of address;" lines, as the automatic reviewer writes its state. Null when
// the message is not a state message (a greeting, "I started the review").
function readAutomaticState(text, settings) {
  const lines = String(text ?? "")
    .split(/\r?\n|<br\s*\/?>/i)
    .map(cleanText)
    .filter(Boolean);
  const item = new RegExp(settings.item, "i");
  const items = [];
  let section = null;
  let listed = false;

  for (const line of lines) {
    const key = labelKey(line);
    const header = settings.sections.find(({ header: headerPattern }) =>
      new RegExp(headerPattern, "i").test(key),
    );

    if (header) {
      section = header.kind;
      listed = true;
      continue;
    }

    const match = section && item.exec(line);

    if (!match) {
      section = null;
      continue;
    }

    if (section === "signature") {
      const signer = settings.signers.find(({ pattern: rolePattern }) =>
        new RegExp(rolePattern, "i").test(labelKey(match[1])),
      );
      items.push({ kind: "signature", role: signer?.role ?? "other" });
    } else {
      const itemText = maskPersonalData(cleanText(match[1]));

      if (itemText) {
        items.push({ kind: section, text: itemText });
      }
    }
  }

  const clear = new RegExp(settings.clear, "i").test(labelKey(text));

  return listed || clear ? { clear, items } : null;
}

function requireSearch(body, section) {
  if (!Object.values(body).includes("{search}")) {
    throw new SourceError({
      message: `O perfil do sistema de origem não tem busca em ${section}.`,
      action:
        'Ponha "{search}" no campo de busca do corpo dessa consulta, no perfil apontado por SOURCE_PROFILE.',
    });
  }
}

function readPause() {
  const value = Number(process.env.SOURCE_PAUSE_MS);
  return process.env.SOURCE_PAUSE_MS !== undefined &&
    Number.isFinite(value) &&
    value >= 0
    ? value
    : DEFAULT_PAUSE_MS;
}

function parseData(value) {
  if (value && typeof value === "object") {
    return value;
  }

  if (typeof value === "string" && /^\s*[[{]/.test(value)) {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }

  return null;
}

function cleanText(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

// What the reviewer asked for in a correction request, without e-mails and numbers, cut when long
function describeRequest(value) {
  const text = maskPersonalData(cleanText(value));

  if (text.length <= DESCRIPTION_MAX_LENGTH) {
    return text || null;
  }

  return `${text.slice(0, DESCRIPTION_MAX_LENGTH - 1).trimEnd()}…`;
}

// E-mails and numbers (documents, phones, postal codes, dates) never leave a description
function maskPersonalData(text) {
  return text
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[e-mail]")
    .replace(/[+(]?\d[\d.\-/() ]{2,}\d/g, (match) =>
      match.replace(/\D/g, "").length >= 4 ? "[número]" : match,
    );
}

// "2026-12-03T14:22:10" in the system's time zone, or a time with its own offset, as an ISO instant
function toInstant(value, timeZone) {
  if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(value)) {
    return new Date(value).toISOString();
  }

  const asUtc = new Date(`${value}Z`);

  if (Number.isNaN(asUtc.getTime())) {
    throw new SourceError({
      message:
        "O sistema de origem respondeu o chat num formato inesperado (campos: sentAt).",
      action:
        "As consultas podem ter mudado: confira o perfil apontado por SOURCE_PROFILE.",
    });
  }
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(asUtc)
      .map(({ type, value: part }) => [type, part]),
  );
  const zoned = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  const offset = zoned - Math.floor(asUtc.getTime() / 1000) * 1000;

  return new Date(asUtc.getTime() - offset).toISOString();
}

// The fields and a file, as a browser's form with a file sends them: the request's own boundary goes in
// the header by itself
function encodeForm(values, field, { content, name, type }) {
  const form = new FormData();

  for (const [key, value] of formFields(values)) {
    form.append(key, value);
  }

  form.append(field, new Blob([content], { type }), name);

  return { headers: {}, body: form };
}

function encodeBody(format, values) {
  if (format === "json") {
    return {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(values),
    };
  }

  return {
    headers: {
      "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
    },
    body: new URLSearchParams(formFields(values)).toString(),
  };
}

// The fields of a form, [name, value]. A list of plain values goes as the same field once for each
// item, as a browser's form sends it; an object goes as "sale[code]", and a list of objects as
// "sale[items][0][code]".
function formFields(values, parent = null) {
  return Object.entries(values).flatMap(([key, value]) => {
    const name = parent === null ? key : `${parent}[${key}]`;

    if (Array.isArray(value)) {
      return value.flatMap((item, index) =>
        item !== null && typeof item === "object"
          ? formFields(item, `${name}[${index}]`)
          : [[name, String(item ?? "")]],
      );
    }

    return value !== null && typeof value === "object"
      ? formFields(value, name)
      : [[name, String(value ?? "")]];
  });
}

// { company: "erp.company" } and an item of an answer: { company: 3 }. empty stands for a value that is
// not there; without it, that is an error.
function pickValues(fields, item, empty = null) {
  return Object.fromEntries(
    Object.entries(fields).map(([name, path]) => {
      const value = get(item, path) ?? empty;

      if (value === null) {
        throw unexpectedFields([path]);
      }

      return [name, value];
    }),
  );
}

// "Não  encontrado" and "NAO ENCONTRADO" are the same label
function labelKey(label) {
  return String(label ?? "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

function digestPassword(password, digest) {
  return digest === "md5"
    ? createHash("md5").update(password, "utf8").digest("hex")
    : password;
}

// "{name}" anywhere in the template, lists and objects inside it included, becomes the value of "name"
function fillTemplate(template, values) {
  const fill = (value) => {
    if (Array.isArray(value)) {
      return value.map(fill);
    }

    if (value !== null && typeof value === "object") {
      return fillTemplate(value, values);
    }

    const placeholder =
      typeof value === "string" ? value.match(/^\{(\w+)\}$/) : null;
    return placeholder ? values[placeholder[1]] : value;
  };

  return Object.fromEntries(
    Object.entries(template).map(([key, value]) => [key, fill(value)]),
  );
}

// The contract's code in the address a notice leads to ("/review?chat=1234", with "chat" as the
// parameter), or null when the address is about something else
function contractOfContext(context, parameter) {
  if (!context) {
    return null;
  }

  let code;

  try {
    code = Number(
      new URL(context, "http://source.invalid").searchParams.get(parameter),
    );
  } catch {
    return null;
  }

  return Number.isSafeInteger(code) && code > 0 ? code : null;
}

// An answer that comes as text or as a JSON string, trimmed
function plainAnswer(text) {
  const answer = text.trim();

  try {
    const parsed = JSON.parse(answer);
    return typeof parsed === "string" ? parsed.trim() : answer;
  } catch {
    return answer;
  }
}

// JSON, or JSON inside a JSON string, as some answers come; undefined when it is neither
function parseJson(text) {
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === "string" ? JSON.parse(parsed) : parsed;
  } catch {
    return undefined;
  }
}

function get(object, path) {
  return path
    .split(".")
    .reduce((value, key) => (value == null ? undefined : value[key]), object);
}

// Names the fields that failed, never their values
function unexpectedFormat(error) {
  const fields = [
    ...new Set(error.issues.map((issue) => issue.path.join(".") || "(raiz)")),
  ];

  return new SourceError({
    cause: error,
    message: `O sistema de origem respondeu num formato inesperado (campos: ${fields.join(", ")}).`,
    action:
      "As consultas podem ter mudado: confira o perfil apontado por SOURCE_PROFILE.",
  });
}

// The same error for a field the answer does not have: only the field's name goes in it
function unexpectedFields(fields) {
  return new SourceError({
    message: `O sistema de origem respondeu num formato inesperado (campos: ${fields.join(", ")}).`,
    action:
      "As consultas podem ter mudado: confira o perfil apontado por SOURCE_PROFILE.",
  });
}

function isNetworkFailure(error) {
  return (
    (error instanceof TypeError && error.message === "fetch failed") ||
    error?.name === "TimeoutError" ||
    error?.name === "AbortError"
  );
}

// The cities of SOURCE_CITIES with their launch dates, without signing in: { code, developments,
// launchDate }
function configuredCities() {
  return withLaunchDates(
    parseCities(process.env.SOURCE_CITIES ?? ""),
    process.env.SOURCE_LAUNCH_DATES,
  );
}

function halt(value) {
  halted = value === true;
}

// The daily limits, from the worker: take(kind) counts a request and says whether it may go
function limit(take) {
  withinLimit = take;
}

async function assertWithinLimit(kind) {
  if (withinLimit && !(await withinLimit(kind))) {
    throw new SourceLimitError(LIMIT_REFUSALS[kind]);
  }
}

// Sends one request in its turn: after the one on its way, and SOURCE_PAUSE_MS after the last one
// ended, so the requests of every job of the worker go one at a time. send fetches and reads the whole
// answer; the signal gives up the wait.
function paced(send, signal) {
  const turn = line.then(async () => {
    const wait = lastEndedAt + readPause() - Date.now();

    if (wait > 0) {
      await sleep(wait, undefined, { signal });
    }

    assertRunning();

    try {
      return await send();
    } finally {
      lastEndedAt = Date.now();
    }
  });

  line = turn.catch(() => {});
  return turn;
}

function assertRunning() {
  if (halted) {
    throw new SourceError({
      message:
        'O worker está parado: alguém clicou em "Parar o worker" na tela de status.',
      action:
        'Para o Terene voltar a ler o sistema de origem, clique em "Ligar o worker" na tela de status.',
    });
  }
}

function emptyUsage() {
  return { requests: 0, bytes: 0, kinds: {} };
}

function count(kind) {
  usage.requests++;
  usage.kinds[kind] = (usage.kinds[kind] ?? 0) + 1;
}

// What this process asked of the source system since the last call: { requests, bytes (of the files
// read), kinds: { chat: 46, list: 4, ... } }. Each try of a request counts.
function takeUsage() {
  const taken = usage;
  usage = emptyUsage();
  return taken;
}

// Whether the profile says how to search the contracts of each of those statuses
async function searchesStatuses(statuses) {
  const { profile } = await loadConfiguration();

  return statuses.every(
    (status) => profile.contractList.statusSearch?.[status],
  );
}

const source = {
  connect,
  configuredCities,
  searchesStatuses,
  halt,
  limit,
  takeUsage,
};

export default source;
