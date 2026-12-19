import { createRouter } from "next-connect";
import reportImages from "#components/report-images.js";
import controller from "#infra/controller.js";
import { NotFoundError } from "#infra/errors.js";
import report from "#models/report.js";

// The reports as 1080x1350 PNG images, of the cities the user sees: /api/v1/report-images/summary
// (city, development, day; without a day, with the approved ones without signatures), /api/v1/report-images/pendencies and /api/v1/report-images/signatures
// (city, development)
const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("read:contract"), getHandler);

export default router.handler(controller.errorHandlers);

const REPORTS = {
  summary: {
    file: "relatorio",
    // With every sending day, the approved ones without signatures go in the same image
    load: async (user, query) => {
      const place = {
        user,
        city: single(query.city),
        development: single(query.development),
      };
      const summary = await report.summarize({
        ...place,
        day: single(query.day),
      });
      const signatures = summary.day ? null : await report.signatures(place);

      return { ...summary, signatures };
    },
    render: (summary) =>
      reportImages.renderSummary(summary, summary.signatures),
  },
  pendencies: {
    file: "pendencias",
    load: (user, query) =>
      report.pendencies({
        user,
        city: single(query.city),
        development: single(query.development),
      }),
    render: reportImages.renderPendencies,
  },
  signatures: {
    file: "assinaturas",
    load: (user, query) =>
      report.signatures({
        user,
        city: single(query.city),
        development: single(query.development),
      }),
    render: reportImages.renderSignatures,
  },
};

async function getHandler(request, response) {
  const chosen = Object.hasOwn(REPORTS, request.query.report)
    ? REPORTS[request.query.report]
    : null;

  if (!chosen) {
    throw new NotFoundError({
      message: "Este relatório não existe.",
      action: 'Peça "summary", "pendencies" ou "signatures".',
    });
  }

  const data = await chosen.load(request.context.user, request.query);

  if (!data.reading) {
    throw new NotFoundError({
      message: "Ainda não há leitura concluída para montar o relatório.",
      action: "Espere a leitura da madrugada ou peça uma leitura.",
    });
  }

  const image = await chosen.render(data);

  response.setHeader("Content-Type", "image/png");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader(
    "Content-Disposition",
    `attachment; filename="${fileName(chosen.file, data)}"`,
  );
  return response.status(200).send(image);
}

// "pendencias-rio-largo-06-12-2026.png"
function fileName(prefix, data) {
  const place = [data.city, data.development].filter(Boolean).join(" ");
  const day = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(new Date(data.reading.finished_at));

  return `${[prefix, place || "todas-as-cidades", day]
    .join(" ")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")}.png`;
}

function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}
