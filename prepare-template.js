/*
  PREPARADOR DE PLANTILLAS

  Uso:
      npm run prepare

  Este script necesita una plantilla PDF donde los marcadores
  aparezcan literalmente como:

      {{nombreCompleto}}
      {{cedula}}
      {{email}}

  pdf-lib no expone el texto/posición de una página PDF de forma
  suficientemente directa para localizar esos marcadores.

  Para esta demo usamos una dependencia pequeña y estable:
  pdfjs-dist, que extrae texto y coordenadas.

  El script crea:
      templates/template-map.json

  El JSON contiene la posición de cada {{variable}} encontrada.

  Si un marcador no aparece en el PDF, no se agregará al mapa.
*/

const fs = require("fs");
const path = require("path");

async function main() {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");

  const pdfPath = path.join(__dirname, "templates", "Solicitud-de-Instalacion-template.pdf");

  if (!fs.existsSync(pdfPath)) {
    throw new Error("No existe templates/Solicitud-de-Instalacion-template.pdf");
  }

  const data = new Uint8Array(fs.readFileSync(pdfPath));
  const pdf = await pdfjs.getDocument({ data }).promise;

  const markers = [];
  const markerRegex = /\{\{([a-zA-Z0-9_.-]+)\}\}/g;

  for (let pageIndex = 0; pageIndex < pdf.numPages; pageIndex++) {
    const page = await pdf.getPage(pageIndex + 1);
    const content = await page.getTextContent();

    for (const item of content.items) {
      if (!("str" in item)) continue;

      let match;
      while ((match = markerRegex.exec(item.str)) !== null) {
        const variable = match[1];

        /*
          PDF.js entrega transform = [a,b,c,d,e,f].
          e/f representan la posición base del texto.
          width/height aproximan el área que debemos cubrir.
        */
        const fontSize = Math.max(
          7,
          Math.round(Math.abs(item.transform?.[3] || 10))
        );

        const x = item.transform?.[4] || 0;
        const y = item.transform?.[5] || 0;

        markers.push({
          variable,
          marker: match[0],
          page: pageIndex,
          x,
          y: y - fontSize * 0.2,
          width: Math.max(item.width || 0, match[0].length * fontSize * 0.55) + 4,
          height: fontSize + 5,
          fontSize
        });
      }
    }
  }

  const output = {
    version: 2,
    generatedAt: new Date().toISOString(),
    markers
  };

  fs.writeFileSync(
    path.join(__dirname, "templates", "template-map.json"),
    JSON.stringify(output, null, 2),
    "utf8"
  );

  console.log(`Marcadores encontrados: ${markers.length}`);
  for (const m of markers) {
    console.log(`- página ${m.page + 1}: ${m.marker} -> ${m.variable}`);
  }

  if (!markers.length) {
    console.log("");
    console.log("No se encontraron {{variables}}.");
    console.log("Recuerda que deben estar realmente escritos dentro del PDF.");
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
