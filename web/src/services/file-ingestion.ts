import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export type LocalFileKind = "text" | "pdf" | "image";

export type IngestedLocalFile = {
  kind: LocalFileKind;
  blob: Blob;
  mimeType: string;
  size: number;
  extension: string;
};

const TEXT_EXTENSIONS = new Set([
  "txt", "md", "mdx", "csv", "json", "js", "jsx", "ts", "tsx", "py",
  "html", "css", "scss", "sql", "sh", "yaml", "yml", "toml", "xml",
  "log", "ini",
]);
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_TEXT_SOURCE_BYTES = 20 * 1024;
const MAX_PDF_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_EXTRACTED_TEXT_BYTES = 32 * 1024;
const MAX_PDF_PAGES = 20;
const MAX_IMAGE_BYTES = 48 * 1024;
const MAX_IMAGE_DIMENSION = 1280;

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > -1 ? name.slice(dot + 1).toLowerCase() : "";
}

function isTextFile(file: File, extension: string): boolean {
  return TEXT_EXTENSIONS.has(extension) &&
    (!file.type || file.type.startsWith("text/") || file.type === "application/json" ||
      file.type === "application/sql" || file.type === "application/xml" ||
      file.type === "application/javascript");
}

async function readTextFile(file: File, extension: string): Promise<IngestedLocalFile> {
  if (file.size === 0 || file.size > MAX_TEXT_SOURCE_BYTES) {
    throw new Error(file.name + " doit être un fichier non vide de 20 Ko maximum.");
  }
  const text = await file.text();
  if (text.includes("\u0000")) throw new Error(file.name + " semble être un fichier binaire.");
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  if (blob.size > MAX_EXTRACTED_TEXT_BYTES) throw new Error(file.name + " dépasse la taille texte autorisée.");
  return { kind: "text", blob, mimeType: "text/plain", size: blob.size, extension };
}

async function readPdfFile(file: File): Promise<IngestedLocalFile> {
  if (file.size === 0 || file.size > MAX_PDF_SOURCE_BYTES) {
    throw new Error(file.name + " doit peser 8 Mo maximum.");
  }

  const loadingTask = getDocument({
    data: new Uint8Array(await file.arrayBuffer()),
    isEvalSupported: false,
    useSystemFonts: false,
  });

  try {
    const pdf = await loadingTask.promise;
    if (pdf.numPages > MAX_PDF_PAGES) {
      throw new Error(file.name + " dépasse la limite de " + MAX_PDF_PAGES + " pages.");
    }

    const pages: string[] = [];
    let characterCount = 0;
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent();
      const line = content.items
        .filter((item): item is typeof item & { str: string } => "str" in item)
        .map((item) => item.str)
        .join(" ")
        .replace(/[ \t]+/g, " ")
        .trim();

      characterCount += line.length;
      if (characterCount > MAX_EXTRACTED_TEXT_BYTES) {
        throw new Error(file.name + " dépasse la limite de texte extraite (32 Ko).");
      }
      if (line) pages.push("[Page " + pageNumber + "]\n" + line);
    }

    const extracted = pages.join("\n\n");
    if (!extracted.trim()) {
      throw new Error(file.name + " ne contient pas de texte extractible. Les PDF scannés ne sont pas pris en charge.");
    }

    const blob = new Blob([extracted], { type: "text/plain;charset=utf-8" });
    return { kind: "pdf", blob, mimeType: "application/pdf", size: blob.size, extension: "pdf" };
  } finally {
    await loadingTask.destroy();
  }
}

async function compressImage(file: File, extension: string): Promise<IngestedLocalFile> {
  if (!IMAGE_TYPES.has(file.type)) {
    throw new Error("Format image non pris en charge. Utilise JPG, PNG ou WebP.");
  }
  if (file.size === 0 || file.size > MAX_IMAGE_SOURCE_BYTES) {
    throw new Error(file.name + " doit peser 8 Mo maximum avant compression.");
  }
  if (typeof createImageBitmap !== "function") {
    throw new Error("La compression d'images n'est pas disponible dans ce navigateur.");
  }

  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error("Impossible de préparer l'image.");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

    let compressed: Blob | null = null;
    for (const quality of [0.78, 0.66, 0.54, 0.42, 0.32, 0.24]) {
      compressed = await new Promise<Blob | null>((resolve) => {
        canvas.toBlob(resolve, "image/webp", quality);
      });
      if (compressed && compressed.size <= MAX_IMAGE_BYTES) break;
    }
    if (!compressed || compressed.size > MAX_IMAGE_BYTES) {
      throw new Error(file.name + " reste trop volumineuse après compression (48 Ko maximum).");
    }

    return {
      kind: "image",
      blob: compressed,
      mimeType: "image/webp",
      size: compressed.size,
      extension: extension || "image",
    };
  } finally {
    bitmap.close();
  }
}

export async function ingestLocalFile(file: File): Promise<IngestedLocalFile> {
  const extension = extensionOf(file.name);
  if (file.type === "application/pdf" || extension === "pdf") return readPdfFile(file);
  if (file.type.startsWith("image/")) return compressImage(file, extension);
  if (isTextFile(file, extension)) return readTextFile(file, extension);
  throw new Error("Format non pris en charge : " + (extension || file.name) + ".");
}

export async function imageBlobToDataUrl(blob: Blob): Promise<string> {
  if (!blob.type.startsWith("image/")) throw new Error("Le fichier stocké n'est pas une image.");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
  }
  return "data:" + blob.type + ";base64," + btoa(binary);
}
