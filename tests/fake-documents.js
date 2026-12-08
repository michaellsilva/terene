import { createCanvas } from "@napi-rs/canvas";

// Invented documents for the fake source to serve as attachments: a picture with lines of text, a PDF
// with text of its own, a PDF made of scanned pages. No real document is ever used in a test.

// A picture with the lines written on it. quarterTurns lays it on its side, like a photo taken with
// the phone turned.
function picture(lines, { format = "image/png", quarterTurns = 0 } = {}) {
  const upright = write(lines, 1000, 120 + lines.length * 60);

  if (quarterTurns === 0) {
    return upright.toBuffer(format);
  }

  const sideways = quarterTurns % 2 === 1;
  const turned = createCanvas(
    sideways ? upright.height : upright.width,
    sideways ? upright.width : upright.height,
  );
  const context = turned.getContext("2d");
  context.translate(turned.width / 2, turned.height / 2);
  context.rotate((quarterTurns * Math.PI) / 2);
  context.drawImage(upright, -upright.width / 2, -upright.height / 2);

  return turned.toBuffer(format);
}

// A page of a PDF that is a picture, as a scanner makes it
function scanned(lines) {
  const canvas = write(lines, 1000, 1414);

  return {
    jpeg: canvas.toBuffer("image/jpeg"),
    width: canvas.width,
    height: canvas.height,
  };
}

// A PDF: each page is either lines of text, which become the PDF's own text, or a scanned() picture.
// size is the page's, in points: an A4 sheet unless told otherwise.
function pdf(pages, { size: [sheetWidth, sheetHeight] = [595, 842] } = {}) {
  const objects = [];
  const add = (object) => objects.push(object);
  const catalog = add(null);
  const tree = add(null);
  const font = add(
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  );
  const kids = [];

  for (const page of pages) {
    let resources;
    let stream;

    if (Array.isArray(page)) {
      resources = `<< /Font << /F1 ${font} 0 R >> >>`;
      stream = Buffer.from(
        `BT /F1 14 Tf 50 ${sheetHeight - 62} Td 18 TL ${page
          .map((line) => `(${line.replace(/[()\\]/g, "\\$&")}) Tj T*`)
          .join(" ")} ET`,
        "latin1",
      );
    } else {
      const height = Math.round((sheetWidth * page.height) / page.width);
      const image = add({
        dictionary: `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.length} >>`,
        stream: page.jpeg,
      });
      resources = `<< /XObject << /Im1 ${image} 0 R >> >>`;
      stream = Buffer.from(
        `q ${sheetWidth} 0 0 ${height} 0 ${sheetHeight - height} cm /Im1 Do Q`,
        "latin1",
      );
    }

    const content = add({
      dictionary: `<< /Length ${stream.length} >>`,
      stream,
    });
    kids.push(
      add(
        `<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 ${sheetWidth} ${sheetHeight}] /Resources ${resources} /Contents ${content} 0 R >>`,
      ),
    );
  }

  objects[catalog - 1] = `<< /Type /Catalog /Pages ${tree} 0 R >>`;
  objects[tree - 1] =
    `<< /Type /Pages /Kids [${kids.map((kid) => `${kid} 0 R`).join(" ")}] /Count ${kids.length} >>`;

  const chunks = [];
  const offsets = [];
  let length = 0;
  const push = (chunk) => {
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk, "latin1");
    chunks.push(buffer);
    length += buffer.length;
  };

  push("%PDF-1.4\n");

  objects.forEach((object, index) => {
    offsets.push(length);
    push(`${index + 1} 0 obj\n`);

    if (typeof object === "string") {
      push(`${object}\n`);
    } else {
      push(`${object.dictionary}\nstream\n`);
      push(object.stream);
      push("\nendstream\n");
    }

    push("endobj\n");
  });

  const table = length;
  push(
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
      .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
      .join("")}`,
  );
  push(
    `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${table}\n%%EOF\n`,
  );

  return Buffer.concat(chunks);
}

function write(lines, width, height) {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, width, height);
  context.fillStyle = "#000000";
  context.font = "32px sans-serif";
  lines.forEach((line, index) => context.fillText(line, 60, 100 + index * 60));

  return canvas;
}

const fakeDocuments = { picture, scanned, pdf };

export default fakeDocuments;
