require("dotenv").config();

const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const multer = require("multer");
const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");

const { saveDocument, getDocument, updateDocument } = require("./lib/documentsStore");
const { generateSumilladoDocument } = require("./services/pdfBuilder.service");
const { firmarDocumento } = require("./services/oneshot.service");

const app = express();
const PORT = process.env.PORT || 3000;

// Para recibir la "evidencia biométrica" (selfie/documento) como
// multipart/form-data en el endpoint de firma. Se mantiene en
// memoria porque solo se reenvía a Oneshot, no se persiste.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }
});

// Palabra clave que PDF Builder busca dentro del PDF para saber
// dónde estampar las sumillas. Debe ser el texto LITERAL que
// existe dentro del PDF generado. Se agregó directamente en el
// documento base con arrobas ("@FirmaCliente@"), por eso el
// keyword tiene que coincidir exactamente con eso.
const SIGNATURE_KEYWORD = process.env.SIGNATURE_KEYWORD || "@FirmaCliente@";

const ROOT = __dirname;
const TEMPLATES_DIR = path.join(ROOT, "templates");
const DEFAULT_TEMPLATE_FILE = "Solicitud-de-Instalacion.pdf";
const TEMPLATE_PATH = path.join(TEMPLATES_DIR, DEFAULT_TEMPLATE_FILE);
const OUTPUT_DIR = path.join(ROOT, "output");

app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(ROOT, "public")));
app.use("/output", express.static(OUTPUT_DIR));

// Sirve los .pdf de templates/ para que el editor visual los pueda
// renderizar en el navegador con pdf.js.
app.use("/templates-raw", express.static(path.join(ROOT, "templates")));

// Sirve pdf.js directamente desde node_modules: evita depender de un
// CDN externo y garantiza que la versión coincide con la usada en el
// backend (pdfjs-dist ya es una dependencia del proyecto).
app.use(
  "/vendor/pdfjs",
  express.static(path.join(ROOT, "node_modules", "pdfjs-dist", "build"))
);

if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });

/*
  ============================================================
  MOTOR DE VARIABLES {{...}}
  ============================================================

  Importante:
  pdf-lib NO permite buscar texto arbitrario de una página PDF
  y reemplazarlo directamente.

  Por eso esta demo utiliza una plantilla PDF preparada con
  marcadores {{variable}} y un índice de posiciones generado
  desde un archivo .json.

  La idea funcional es:

      {{nombreCompleto}} -> Juan Pérez
      {{cedula}}         -> 0912345678

  NO se usan coordenadas de los datos del cliente.
  Las coordenadas pertenecen únicamente a los marcadores de
  la plantilla.

  Para que el motor sea realmente "por marcador", ejecuta:

      npm run prepare

  contra una plantilla donde existan los textos {{...}}.

  El preparador genera template-map.json leyendo los marcadores
  del PDF y sus posiciones.
*/

function sanitizeFileName(value) {
  return String(value || "documento")
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 80);
}

function normalizeData(data) {
  const result = { ...data };

  if (!result.nombreCompleto) {
    result.nombreCompleto = [result.nombres, result.apellidos]
      .filter(Boolean)
      .join(" ");
  }

  if (!result.identificacion && result.cedula) {
    result.identificacion = result.cedula;
  }

  return result;
}

/*
  ============================================================
  ADMINISTRADOR DE PLANTILLAS VISUAL
  ============================================================

  El editor (public/editor.html) ya no depende de que el PDF
  contenga texto "{{variable}}" extraíble. En vez de eso, un
  humano arrastra campos sobre el render del PDF y el frontend
  guarda un array de campos con la MISMA forma que ya consumía
  drawValue():

      { variable, page, x, y, width, height, fontSize }

  Cada plantilla nueva guarda su mapa como
  "templates/<archivo>.map.json". La plantilla original sigue
  soportando "templates/template-map.json" (generado por
  prepare-template.js) como fallback, para no romper la demo v2.
*/

// Evita path traversal: solo nombres de archivo simples que
// realmente existan dentro de templates/.
function safeTemplateFile(fileName) {
  const name = path.basename(String(fileName || ""));
  if (!name.toLowerCase().endsWith(".pdf")) {
    throw new Error("Nombre de plantilla inválido.");
  }
  const fullPath = path.join(TEMPLATES_DIR, name);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`No existe la plantilla templates/${name}`);
  }
  return name;
}

function mapPathFor(fileName) {
  return path.join(TEMPLATES_DIR, `${fileName}.map.json`);
}

function normalizeFileName(value) {
  return String(value)
    .replace(/[áéíóúüñ]/gi, character => ({
      á: "a",
      é: "e",
      í: "i",
      ó: "o",
      ú: "u",
      ü: "u",
      ñ: "n"
    }[character.toLowerCase()] || character))
    .toLowerCase();
}

function findMapPath(fileName) {
  const exactPath = mapPathFor(fileName);
  if (fs.existsSync(exactPath)) return exactPath;

  const expected = normalizeFileName(`${fileName}.map.json`);
  const equivalent = fs
    .readdirSync(TEMPLATES_DIR)
    .find(entry => normalizeFileName(entry) === expected);

  return equivalent ? path.join(TEMPLATES_DIR, equivalent) : null;
}

function loadTemplateMap(fileName = DEFAULT_TEMPLATE_FILE) {
  const name = safeTemplateFile(fileName);
  const newStylePath = findMapPath(name);

  if (newStylePath) {
    return JSON.parse(fs.readFileSync(newStylePath, "utf8"));
  }

  // Fallback: mapa legado generado por "npm run prepare" para la
  // plantilla por defecto.
  const legacyPath = path.join(TEMPLATES_DIR, "template-map.json");
  if (name === DEFAULT_TEMPLATE_FILE && fs.existsSync(legacyPath)) {
    return JSON.parse(fs.readFileSync(legacyPath, "utf8"));
  }

  return { version: 2, generatedAt: null, markers: [] };
}

function saveTemplateMap(fileName, fields) {
  const name = safeTemplateFile(fileName);

  if (!Array.isArray(fields)) {
    throw new Error("El body debe incluir 'fields' como arreglo.");
  }

  const variableRegex = /^[a-zA-Z0-9_.-]+$/;
  const markers = fields.map((field, index) => {
    const variable = String(field.variable || "").trim();
    if (!variable || !variableRegex.test(variable)) {
      throw new Error(
        `Campo #${index + 1}: nombre de variable inválido ("${field.variable}"). Usa solo letras, números, "_", "-" o ".".`
      );
    }

    const type = field.type === "mark" ? "mark" : field.type === "firma" ? "firma" : "text";

    const page = Number(field.page);
    const x = Number(field.x);
    const y = Number(field.y);
    const width = Number(field.width);
    const height = Number(field.height);
    const fontSize = Number(field.fontSize);

    for (const [key, value] of Object.entries({ page, x, y, width, height, fontSize })) {
      if (!Number.isFinite(value)) {
        throw new Error(`Campo #${index + 1} ("${variable}"): "${key}" debe ser numérico.`);
      }
    }

    const marker = {
      type,
      variable,
      marker: `{{${variable}}}`,
      page,
      x,
      y,
      width,
      height,
      fontSize
    };

    // Campos exclusivos del tipo "mark": a qué valor responde este
    // casillero en particular, y con qué símbolo se marca.
    if (type === "mark") {
      const value = String(field.value ?? "").trim();
      if (!value) {
        throw new Error(`Campo #${index + 1} ("${variable}"): los campos tipo "Marca" necesitan un "Valor esperado".`);
      }
      marker.value = value;
      marker.symbol = String(field.symbol || "X").trim() || "X";
    }

    return marker;
  });

  const output = {
    version: 2,
    generatedAt: new Date().toISOString(),
    source: "visual-editor",
    markers
  };

  fs.writeFileSync(mapPathFor(name), JSON.stringify(output, null, 2), "utf8");
  return output;
}

function drawValue(page, value, marker, font) {
  const text = String(value ?? "");

  // Cubrimos SOLO el área del marcador, no una coordenada arbitraria.
  page.drawRectangle({
    x: marker.x,
    y: marker.y,
    width: marker.width,
    height: marker.height,
    color: rgb(1, 1, 1),
    opacity: 1
  });

  page.drawText(text, {
    x: marker.x,
    y: marker.y + Math.max(0, marker.height - marker.fontSize) * 0.25,
    size: marker.fontSize,
    font,
    color: rgb(0, 0, 0),
    maxWidth: marker.width
  });
}

// Compara el valor recibido contra el valor esperado de un campo tipo
// "marca". Soporta selección única (string) y múltiple (array).
function isOptionSelected(fieldValue, expectedValue) {
  if (fieldValue === undefined || fieldValue === null || fieldValue === "") return false;
  const expected = String(expectedValue ?? "").trim().toLowerCase();
  if (!expected) return false;

  if (Array.isArray(fieldValue)) {
    return fieldValue.some(v => String(v).trim().toLowerCase() === expected);
  }
  return String(fieldValue).trim().toLowerCase() === expected;
}

// Dibuja la palabra clave de firma SIEMPRE, en blanco (invisible al
// ojo, pero es texto real extraíble del PDF: PDF Builder la busca
// con wordToFind para saber dónde estampar la sumilla). No depende
// de ningún dato recibido — es fija.
function drawFirmaKeyword(page, marker, font) {
  page.drawText(SIGNATURE_KEYWORD, {
    x: marker.x,
    y: marker.y + Math.max(0, marker.height - marker.fontSize) * 0.25,
    size: marker.fontSize,
    font,
    color: rgb(1, 1, 1)
  });
}

// Dibuja el símbolo (X, ✓, etc.) DENTRO del casillero ya impreso en el
// PDF base. A diferencia de drawValue(), NO se pinta un rectángulo
// blanco encima: el casillero es arte fijo de la plantilla, solo
// queremos "marcarlo", no taparlo.
function drawMark(page, marker, font) {
  const symbol = marker.symbol || "X";
  const size = marker.fontSize || Math.min(marker.width, marker.height) * 0.85;

  page.drawText(symbol, {
    x: marker.x + marker.width * 0.18,
    y: marker.y + marker.height * 0.18,
    size,
    font,
    color: rgb(0, 0, 0)
  });
}

async function generatePdf(data, templateFile = DEFAULT_TEMPLATE_FILE) {
  const name = safeTemplateFile(templateFile);
  const templatePath = path.join(TEMPLATES_DIR, name);

  const templateMap = loadTemplateMap(name);
  const normalized = normalizeData(data);

  const bytes = fs.readFileSync(templatePath);
  const pdfDoc = await PDFDocument.load(bytes);
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

  const pages = pdfDoc.getPages();

  for (const marker of templateMap.markers || []) {
    const page = pages[marker.page];
    if (!page) continue;

    if (marker.type === "mark") {
      // Campo tipo "marca": se estampa el símbolo SOLO si el dato
      // recibido coincide con el valor esperado de ESTE casillero
      // en particular (varios campos "mark" comparten la misma
      // variable, cada uno con su propio "value").
      if (isOptionSelected(normalized[marker.variable], marker.value)) {
        drawMark(page, marker, font);
      }
      continue;
    }

    if (marker.type === "firma") {
      // Campo tipo "firma": SIEMPRE se imprime, sin depender de
      // ningún dato recibido. Puede haber varios en el documento
      // (uno por página, por ejemplo).
      drawFirmaKeyword(page, marker, font);
      continue;
    }

    const value = normalized[marker.variable];
    // Si WhatsApp no envió la variable, no estampamos nada.
    if (value === undefined || value === null || value === "") continue;
    drawValue(page, value, marker, font);
  }

  const fileId = sanitizeFileName(
    normalized.identificacion || normalized.cedula || Date.now()
  );

  const outputName = `solicitud-${fileId}-${Date.now()}.pdf`;
  const outputPath = path.join(OUTPUT_DIR, outputName);

  fs.writeFileSync(outputPath, await pdfDoc.save());

  return outputName;
}

app.get("/api/health", (_req, res) => {
  res.json({
    success: true,
    service: "pdf-whatsapp-demo-v2",
    mode: "marker-based"
  });
});

// El editor visual necesita saber cuál es la palabra clave de firma
// para mostrarla como referencia (campos tipo "Firma" siempre la
// imprimen, no es editable por campo).
app.get("/api/signature-keyword", (_req, res) => {
  res.json({ success: true, signatureKeyword: SIGNATURE_KEYWORD });
});

app.get("/api/template", (_req, res) => {
  try {
    const map = loadTemplateMap();
    res.json({
      success: true,
      variables: [...new Set(map.markers.map(x => x.variable))],
      markers: map.markers
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Lista los PDF disponibles en templates/ para el selector del editor.
app.get("/api/templates", (_req, res) => {
  try {
    const files = fs
      .readdirSync(TEMPLATES_DIR)
      .filter(f => f.toLowerCase().endsWith(".pdf"));

    const templates = files.map(file => ({
      file,
      hasMap: Boolean(findMapPath(file)) ||
        (file === DEFAULT_TEMPLATE_FILE &&
          fs.existsSync(path.join(TEMPLATES_DIR, "template-map.json")))
    }));

    res.json({ success: true, templates });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Devuelve el mapa de campos actual de una plantilla (para pre-cargar
// el editor visual con los campos ya guardados).
app.get("/api/templates/:file/map", (req, res) => {
  try {
    const map = loadTemplateMap(req.params.file);
    res.json({ success: true, ...map });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// Guarda el mapa de campos que arma el editor visual (arrastrar y
// soltar), reemplazando la necesidad de escribir {{marcadores}}
// dentro del PDF.
app.post("/api/templates/:file/map", (req, res) => {
  try {
    const fields = req.body && req.body.fields;
    const saved = saveTemplateMap(req.params.file, fields);
    res.json({ success: true, ...saved });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
});

app.post("/api/documents/generate", async (req, res) => {
  try {
    if (!req.body || typeof req.body !== "object") {
      return res.status(400).json({
        success: false,
        message: "El body debe ser un JSON."
      });
    }

    const templateFile = safeTemplateFile(
      req.query.plantilla || req.query.template || DEFAULT_TEMPLATE_FILE
    );
    const fileName = await generatePdf(req.body, templateFile);

    // El ID es lo que permite, más adelante, pedir la firma de
    // ESTE documento concreto sin tener que reenviar los datos:
    // quedan guardados junto al PDF que ya se generó.
    const id = crypto.randomUUID();
    const record = {
      id,
      templateFile,
      data: normalizeData(req.body),
      fileName,
      url: `/output/${fileName}`,
      status: "generado",
      sumilladoFileName: null,
      signedFileName: null,
      signedUrl: null,
      signUuid: null,
      docId: null,
      createdAt: new Date().toISOString()
    };
    saveDocument(record);

    res.json({
      success: true,
      message: "PDF generado correctamente.",
      id,
      fileName,
      url: record.url
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
});

// Consulta el estado de un documento generado (útil para hacer
// polling desde WhatsApp Flow mientras se firma).
app.get("/api/documents/:id", (req, res) => {
  const doc = getDocument(req.params.id);
  if (!doc) {
    return res.status(404).json({ success: false, message: "Documento no encontrado." });
  }
  res.json({ success: true, document: doc });
});

/*
  ============================================================
  FIRMA DEL DOCUMENTO (PDF Builder + Oneshot)
  ============================================================

  Flujo:
    1) Se busca el registro por :id (generado en /generate). De
       ahí se reutilizan LOS MISMOS datos del firmante, no se
       vuelven a pedir.
    2) PDF Builder (/api/edit-word) recibe el PDF ya lleno y una
       palabra clave (@FirmaCliente@). PDF Builder localiza esa
       palabra en el PDF y estampa las sumillas ahí -> devuelve
       el "documento sumillado".
    3) Oneshot recibe el sumillado + un documento de evidencia
       biométrica y corre su flujo completo (request -> upload ->
       generate-otp -> sign -> document firmado) -> devuelve el
       PDF firmado con certificado.
    4) Se guarda el PDF firmado en /output y se actualiza el
       registro del documento.
*/
function buildSignerOptionsFromData(data) {
  const fullName = String(data.nombreCompleto || "").trim();
  const parts = fullName.split(/\s+/).filter(Boolean);

  // Heurística simple: en Ecuador el nombre completo suele venir
  // como "Nombres Apellido1 Apellido2". Si el formulario de
  // WhatsApp ya envía nombres/apellidos por separado, se usan
  // esos directamente (ver normalizeData).
  let given_name = fullName;
  let surname_1 = data.apellido1 || "";
  let surname_2 = data.apellido2 || "";

  if (!surname_1 && !surname_2 && parts.length >= 3) {
    surname_2 = parts.pop();
    surname_1 = parts.pop();
    given_name = parts.join(" ");
  } else if (!surname_1 && parts.length === 2) {
    surname_1 = parts.pop();
    given_name = parts.join(" ");
  }

  return {
    given_name,
    surname_1,
    surname_2,
    serial_number: data.identificacion || data.cedula || "",
    email: data.email || "",
    mobile_phone_number: data.celular || data.telefonoCasa || "",
    residence_address: data.direccion,
    residence_city: data.ciudad,
    residence_province: data.provincia
  };
}

app.post("/api/documents/:id/sign", upload.single("evidencia"), async (req, res) => {
  try {
    const doc = getDocument(req.params.id);
    if (!doc) {
      return res.status(404).json({ success: false, message: "Documento no encontrado." });
    }
    if (doc.status === "firmado") {
      return res.status(409).json({
        success: false,
        message: "Este documento ya fue firmado.",
        signedUrl: doc.signedUrl
      });
    }

    const generatedPath = path.join(OUTPUT_DIR, doc.fileName);
    if (!fs.existsSync(generatedPath)) {
      return res.status(410).json({
        success: false,
        message: "El PDF generado ya no existe en el servidor."
      });
    }

    const signerName = doc.data.nombreCompleto;
    const nui = doc.data.identificacion || doc.data.cedula;
    const clientName = (req.body && req.body.clientName) || process.env.DEFAULT_CLIENT_NAME;

    if (!signerName || !nui) {
      return res.status(400).json({
        success: false,
        message: "Faltan datos del firmante (nombreCompleto/cedula) en el documento generado."
      });
    }
    if (!clientName) {
      return res.status(400).json({
        success: false,
        message: "Falta 'clientName' (envíalo en el body o define DEFAULT_CLIENT_NAME)."
      });
    }

    const fileBuffer = fs.readFileSync(generatedPath);
    const tenant = req.tenant; // placeholder: aquí engancharías el tenant real (multi-tenant)

    // PASO 1: PDF Builder busca "@FirmaCliente@" y genera las sumillas.
    console.log(`=== FIRMA ${doc.id}: PDF Builder (wordToFind=${SIGNATURE_KEYWORD}) ===`);
    const sumilladoBuffer = await generateSumilladoDocument(
      fileBuffer,
      doc.fileName,
      { name: signerName, nui, clientName, wordToFind: SIGNATURE_KEYWORD },
      tenant
    );

    const sumilladoFileName = `sumillado-${doc.id}.pdf`;
    fs.writeFileSync(path.join(OUTPUT_DIR, sumilladoFileName), sumilladoBuffer);
    updateDocument(doc.id, { sumilladoFileName, status: "sumillado" });

    // PASO 2: Oneshot firma electrónicamente con los mismos datos.
    console.log(`=== FIRMA ${doc.id}: Oneshot ===`);
    const signerOptions = buildSignerOptionsFromData(doc.data);
    const { signedPdfBuffer, signUuid, docId } = await firmarDocumento(
      sumilladoBuffer,
      signerOptions,  // posición 2: options (antes era la 3ra, ahora quitaste extraDocBuffer)
      tenant          // posición 3: tenant
    );

    const signedFileName = `solicitud-${doc.id}-firmada.pdf`;
    fs.writeFileSync(path.join(OUTPUT_DIR, signedFileName), signedPdfBuffer);

    const updated = updateDocument(doc.id, {
      status: "firmado",
      signedFileName,
      signedUrl: `/output/${signedFileName}`,
      signUuid,
      docId
    });

    res.json({
      success: true,
      message: "Documento firmado correctamente.",
      id: doc.id,
      signUuid,
      docId,
      signedUrl: updated.signedUrl
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, message: error.message });
  }
});

app.listen(PORT, () => {
  console.log(`PDF WhatsApp Demo v2: http://localhost:${PORT}`);
});
