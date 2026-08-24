const fs = require("fs");
const path = require("path");

/*
  ============================================================
  STORE DE DOCUMENTOS GENERADOS
  ============================================================

  Persiste en un JSON plano (data/documents.json) el registro de
  cada documento generado por /api/documents/generate:

    {
      id,              // uuid -> identifica el documento generado
      templateFile,    // plantilla usada
      data,            // datos normalizados con los que se llenó el PDF
      fileName,        // pdf-lib output (documento base, sin firmar)
      url,
      status,          // "generado" | "firmado"
      sumilladoFileName,
      signedFileName,
      signedUrl,
      signUuid,        // SIGN-UUID de Oneshot
      docId,           // DOC_ID de Oneshot
      createdAt,
      updatedAt
    }

  Para producción esto debería vivir en la base de datos del
  tenant (Postgres/Mongo/etc). Un JSON en disco es suficiente
  para la demo y para que el flujo end-to-end sea reproducible.
*/

const DATA_DIR = path.join(__dirname, "..", "data");
const DB_PATH = path.join(DATA_DIR, "documents.json");

function ensureDb() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_PATH)) fs.writeFileSync(DB_PATH, "{}", "utf8");
}

function readAll() {
  ensureDb();
  return JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
}

function writeAll(db) {
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2), "utf8");
}

function saveDocument(record) {
  const db = readAll();
  db[record.id] = record;
  writeAll(db);
  return record;
}

function getDocument(id) {
  const db = readAll();
  return db[id] || null;
}

function updateDocument(id, patch) {
  const db = readAll();
  if (!db[id]) return null;
  db[id] = { ...db[id], ...patch, updatedAt: new Date().toISOString() };
  writeAll(db);
  return db[id];
}

module.exports = { saveDocument, getDocument, updateDocument, readAll };
