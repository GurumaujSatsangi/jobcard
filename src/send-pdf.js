// Send a PDFKit document as the response. pipeline() (unlike .pipe()) ends
// the response if the PDF fails half-way, so the browser shows a failed
// download instead of waiting, and the error is logged instead of crashing
// the server as an unhandled stream error.
import { pipeline } from "node:stream";

export function sendPdf(res, doc) {
  pipeline(doc, res, (err) => {
    if (err && err.code !== "ERR_STREAM_PREMATURE_CLOSE") console.error("PDF could not be completed:", err);
  });
}
