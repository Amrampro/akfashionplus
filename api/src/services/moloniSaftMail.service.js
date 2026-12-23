import {
  completeDelivery,
  reserveDelivery,
} from "../models/moloniSaft.model.js";
import { sendEmail } from "./email.service.js";
import { monthRange, retrieveSaft, SaftError } from "./moloniSaft.service.js";

export function validRecipient(address) {
  if (
    typeof address !== "string" ||
    address.length > 254 ||
    /[^\x21-\x7e]/.test(address)
  )
    return false;
  const [local, domain, extra] = address.split("@");
  if (
    extra !== undefined ||
    !domain ||
    local.length > 64 ||
    !/^[a-z0-9_+'%-]+(?:\.[a-z0-9_+'%-]+)*$/i.test(local)
  )
    return false;
  return (
    /^[a-z]{2,63}$/i.test(domain.split(".").at(-1)) &&
    domain.includes(".") &&
    domain
      .split(".")
      .every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))
  );
}

async function submitMail(recipient, month, file) {
  try {
    const info = await sendEmail({
      to: { address: recipient },
      subject: "AK Fashion Plus | SAF-T (PT) de faturação | " + month,
      text: [
        "Bom dia,",
        "",
        "Segue em anexo o ficheiro SAF-T (PT) de faturação da AK Fashion Plus relativo a " +
          month +
          ", gerado pelo Moloni ON.",
        "",
        "Com os melhores cumprimentos,",
        "AK Fashion Plus",
      ].join("\n"),
      attachments: [
        {
          filename: "SAF-T_PT_" + month + ".xml",
          content: file,
          contentType: "application/xml",
          contentDisposition: "attachment",
        },
      ],
    });
    if (
      info.accepted?.length === 1 &&
      info.accepted[0].toLowerCase() === recipient.toLowerCase()
    )
      return "accepted";
    return info.rejected?.length ? "failed" : "unknown";
  } catch (e) {
    // A disconnect after DATA is not evidence that the server refused the email.
    return e.responseCode >= 400 ||
      ["EAUTH", "EENVELOPE", "EDNS", "ECONNECTION", "ETLS"].includes(e.code)
      ? "failed"
      : "unknown";
  }
}

export async function sendSaft(companyId, exportId, actor, input) {
  if (!process.env.SMTP_HOST?.trim())
    return { status: 503, error: "moloni.saft.noMail" };
  const { row, id, error } = await reserveDelivery(
    companyId,
    exportId,
    actor,
    input,
  );
  if (error)
    return { status: error === "moloni.saft.notFound" ? 404 : 409, error };
  let result;
  try {
    result = await retrieveSaft(
      companyId,
      monthRange(row.month),
      "download",
      row,
    );
  } catch (e) {
    const reason =
      e instanceof SaftError ? "moloni." + e.message : "moloni.unavailable";
    await completeDelivery(id, "failed", reason);
    return { status: 502, error: reason };
  }
  const status = await submitMail(input.recipient, row.month, result.file);
  const failure = status === "accepted" ? null : "moloni.saft.mail." + status;
  try {
    await completeDelivery(id, status, failure);
  } catch {
    // SMTP may already have accepted the attachment. Never schedule a retry.
    return { status: 503, error: "moloni.saft.mail.unknown" };
  }
  return failure ? { status: 502, error: failure } : { id, status };
}
