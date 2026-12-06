import nodemailer from "nodemailer";
import { ServiceError } from "#infra/errors.js";

// Every email the app sends goes through here. In development and in the tests the SMTP server is
// Mailpit (infra/compose.yaml), which keeps the messages instead of delivering them.
async function send({ to, subject, text }) {
  const host = process.env.EMAIL_SMTP_HOST;

  if (!host || !process.env.EMAIL_FROM) {
    throw new ServiceError({
      message: "O envio de email do Terene não está configurado.",
      action: "Preencha EMAIL_SMTP_HOST e EMAIL_FROM (veja o README).",
    });
  }

  const transporter = nodemailer.createTransport({
    host,
    port: Number(process.env.EMAIL_SMTP_PORT ?? 587),
    secure: process.env.EMAIL_SMTP_SECURE === "true",
    auth: process.env.EMAIL_SMTP_USER
      ? {
          user: process.env.EMAIL_SMTP_USER,
          pass: process.env.EMAIL_SMTP_PASSWORD,
        }
      : undefined,
  });

  try {
    await transporter.sendMail({
      from: process.env.EMAIL_FROM,
      to,
      subject,
      text,
    });
  } catch (error) {
    throw new ServiceError({
      cause: error,
      message: "Não deu para enviar o email.",
      action: "Tente de novo em alguns minutos.",
    });
  } finally {
    transporter.close();
  }
}

const email = {
  send,
};

export default email;
