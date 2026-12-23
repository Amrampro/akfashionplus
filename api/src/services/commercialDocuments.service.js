import { createHash, randomUUID } from "node:crypto";
import multer from "multer";
import { query } from "../config/database.js";
import { check, integer } from "./purchase.service.js";

export function uploadDocuments(...names) {
  return multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: 5 * 1024 * 1024,
      files: Math.min(names.length, 2),
      fields: 1,
      fieldSize: 100 * 1024,
    },
  }).fields(names.map((name) => ({ name, maxCount: 1 })));
}

const signatures = {
  "application/pdf": "255044462d",
  "image/jpeg": "ffd8ff",
  "image/png": "89504e470d0a1a0a",
};

export function readDocuments(req, allowed) {
  let data;
  try {
    data = JSON.parse(req.body?.payload);
  } catch {
    check(false);
  }
  check(data && typeof data === "object" && !Array.isArray(data));
  const files = {};
  for (const [name, [file]] of Object.entries(req.files || {})) {
    const signature = signatures[file.mimetype];
    check(
      allowed.includes(name) &&
        typeof signature === "string" &&
        file.buffer.subarray(0, 8).toString("hex").startsWith(signature) &&
        file.originalname.length <= 255 &&
        !/[\x00-\x1f]/.test(file.originalname),
      "file",
    );
    files[name] = file;
  }
  return { data, files };
}

// The owner column is selected by the route, never supplied by the request.
function ownerKey(owner) {
  if (owner === "invoice") return "invoice_id";
  if (owner === "expense") return "expense_id";
  if (owner === "lot") return "lot_id";
  throw new Error("Invalid commercial document owner");
}

export function downloadDocument(owner) {
  const column = ownerKey(owner);
  return async (req, res) => {
    const [file] = await query(
      `SELECT d.original_name,d.mime_type,f.content
       FROM commercial_documents d JOIN commercial_document_files f ON f.document_id=d.id
       WHERE d.id=:documentId AND d.${column}=:id`,
      { id: integer(req.params.id), documentId: integer(req.params.document) },
    );
    check(file, "missing", 404);
    res.set("Cache-Control", "private, no-store");
    res.set("X-Content-Type-Options", "nosniff");
    res.attachment(file.original_name).type(file.mime_type).send(file.content);
  };
}

export async function attachDocument(c, owner, id, type, file, userId) {
  if (!file) return null;
  const [doc] = await c.execute(
    `INSERT INTO commercial_documents
    (${ownerKey(owner)},document_type,storage_key,original_name,mime_type,sha256,uploaded_by)
    VALUES(?,?,?,?,?,?,?)`,
    [
      id,
      type,
      randomUUID(),
      file.originalname,
      file.mimetype,
      createHash("sha256").update(file.buffer).digest("hex"),
      userId,
    ],
  );
  await c.execute(
    "INSERT INTO commercial_document_files(document_id,content) VALUES (?,?)",
    [doc.insertId, file.buffer],
  );
  return doc.insertId;
}
