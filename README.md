# PDF WhatsApp Demo v2 — Motor de marcadores {{...}}

Esta versión corrige el problema de la primera demo.

## Concepto

La plantilla debe contener literalmente:

```text
Nombre: {{nombreCompleto}}
Cédula: {{cedula}}
Correo: {{email}}
```

WhatsApp enviará:

```json
{
  "nombreCompleto": "Juan Pérez",
  "cedula": "0912345678",
  "email": "juan@gmail.com"
}
```

El motor sustituye cada marcador encontrado por el valor recibido.

## Importante

Un PDF normal no funciona como HTML/Word: `pdf-lib` no tiene un
método nativo tipo `replaceText("{{nombre}}", "Juan")`.

Por eso el proyecto incluye `prepare-template.js`, que inspecciona
el PDF plantilla, detecta los textos `{{...}}` y genera:

```text
templates/template-map.json
```

El mapa guarda página y posición del marcador. Luego el generador
tapa únicamente el área del marcador y escribe el valor recibido.

## Pasos

### 1. Instalar

```bash
npm install
```

### 2. Preparar el PDF

Pon tu plantilla aquí:

```text
templates/Solicitud-de-Instalacion-template.pdf
```

En el PDF debes reemplazar los espacios donde quieras datos por:

```text
{{nombreCompleto}}
{{cedula}}
{{email}}
{{celular}}
{{direccion}}
{{codigoInmueble}}
```

### 3. Generar el mapa

```bash
npm run prepare
```

Debes ver algo como:

```text
Marcadores encontrados: 6
- página 1: {{nombreCompleto}} -> nombreCompleto
- página 1: {{cedula}} -> cedula
...
```

### 4. Ejecutar

```bash
npm start
```

Abrir:

http://localhost:3000

### 5. Probar API directamente

```http
POST http://localhost:3000/api/documents/generate
Content-Type: application/json
```

```json
{
  "nombreCompleto": "Juan Pérez",
  "cedula": "0912345678",
  "email": "juan@gmail.com",
  "celular": "0999999999",
  "direccion": "Urbanización XYZ",
  "codigoInmueble": "123456"
}
```

## Flujo final

```text
WhatsApp Flow
      |
      | JSON
      v
POST /api/documents/generate
      |
      v
Buscar {{variables}} del PDF
      |
      v
Reemplazar cada marcador
      |
      v
PDF generado
      |
      v
URL del PDF
```

## Administrador de Plantillas Visual (alternativa a {{marcadores}})

En vez de escribir `{{variable}}` dentro del PDF y correr `npm run prepare`,
puedes definir los campos arrastrando sobre el PDF:

```text
http://localhost:3000/editor.html
```

1. Elige la plantilla en el selector superior.
2. Clic en "Dibujar nuevo campo" y arrastra un rectángulo sobre el PDF.
3. Ponle nombre de variable (debe coincidir con la clave que envía WhatsApp)
   y ajusta el `fontSize`, ancho y alto en el panel derecho.
4. Repite para cada dato, cambiando de página con "Anterior / Siguiente".
5. "Guardar plantilla" escribe `templates/<archivo>.map.json`.
6. "Probar plantilla" rellena los campos con valores de prueba y genera
   un PDF real usando el mismo endpoint `/api/documents/generate`.

Esto resuelve la limitación de abajo: como el PDF plantilla ya **no**
necesita contener texto `{{...}}` literal, funciona incluso si el PDF
fragmenta el texto de forma rara o si prefieres que el cliente final
nunca vea un marcador sin reemplazar.

El backend sigue usando exactamente la misma estructura para dibujar
los valores (`drawValue()` en `server.js`), así que ambos métodos —
marcadores automáticos y editor visual — son intercambiables.

## Limitación de esta demo

Los marcadores deben ser texto real dentro del PDF y deben poder ser
extraídos por PDF.js.

Si el PDF fue convertido a imagen, escaneado o el texto está
fragmentado de una forma que impide detectar `{{variable}}`, esta
técnica no lo encontrará. Para esos casos conviene usar AcroForms,
OCR o una plantilla PDF controlada.
