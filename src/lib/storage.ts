import { supabase, isSupabaseConfigured } from "./supabase";

export const BUCKET = "rzv-engenharia";

// Limites alinhados com a configuração do bucket no Supabase (supabase/storage-bucket.sql)
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_IMAGE_SIDE = 1920;
const JPEG_QUALITY = 0.82;

export type UploadedFile = { url: string; type: "image" | "video" | "pdf" | "document" };

// Alguns celulares/computadores não informam o tipo de .doc/.xls: deduz pela extensão.
const EXT_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  // Fotos e vídeos de celular que às vezes chegam sem tipo
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  heic: "image/heic",
  heif: "image/heif",
  mp4: "video/mp4",
  mov: "video/quicktime",
  "3gp": "video/3gpp",
  webm: "video/webm",
};

function safeName(name: string) {
  const base = name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-zA-Z0-9.-]/g, "_")
    .slice(-60);
  const rand = Math.random().toString(36).slice(2, 8);
  return `${Date.now()}-${rand}-${base || "arquivo"}`;
}

/**
 * Reduz fotos grandes de celular (5–15 MB) para ~300–800 KB antes do envio.
 * GIFs e imagens que não podem ser lidas pelo navegador seguem sem alteração.
 */
async function compressImage(file: File): Promise<Blob> {
  if (!file.type.startsWith("image/") || file.type === "image/gif") return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && file.size < 1024 * 1024) {
      bitmap.close();
      return file;
    }
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY)
    );
    return blob && blob.size < file.size ? blob : file;
  } catch {
    // Formatos como HEIC em alguns navegadores: envia o original.
    return file;
  }
}

function friendlyError(message: string) {
  if (/bucket not found/i.test(message)) {
    return `A pasta de arquivos "${BUCKET}" não existe no Supabase. Avise o administrador do sistema.`;
  }
  if (/row-level security|unauthorized|403/i.test(message)) {
    return "O Supabase recusou o envio (permissão). Avise o administrador do sistema.";
  }
  if (/mime type|not supported|invalid_mime/i.test(message)) {
    return "Tipo de arquivo não aceito. Envie foto, vídeo, PDF, Word ou Excel.";
  }
  if (/payload too large|exceeded the maximum/i.test(message)) {
    return "Arquivo grande demais. O limite é 50 MB por arquivo.";
  }
  return message;
}

/** Tipo do arquivo pelo navegador ou, se vier vazio (comum no celular), pela extensão. */
export function mimeOf(file: File | Blob, name: string) {
  const ext = name.split(".").pop()?.toLowerCase() || "";
  return file.type || EXT_TYPES[ext] || "application/octet-stream";
}

/** Confere antes de enviar: arquivo grande demais já aparece com erro, sem esperar o upload. */
export function precheckFile(file: File): string | null {
  const mime = mimeOf(file, file.name);
  // Fotos grandes são reduzidas antes do envio; vídeos e documentos vão do jeito que estão.
  if (!mime.startsWith("image/") && file.size > MAX_FILE_BYTES) {
    const mb = (file.size / 1024 / 1024).toFixed(0);
    return mime.startsWith("video/")
      ? `Vídeo de ${mb} MB (limite 50 MB). Grave um vídeo mais curto ou mande pelo WhatsApp.`
      : `Arquivo de ${mb} MB (limite 50 MB).`;
  }
  if (mime === "application/octet-stream") return "Tipo de arquivo não reconhecido. Envie foto, vídeo, PDF, Word ou Excel.";
  return null;
}

// Se o envio ficar parado (sem nenhum byte saindo) por este tempo, desiste e mostra "Tentar de novo".
// Sem isso, uma queda de internet no celular deixava o arquivo "Carregando" para sempre.
const STALL_MS = 45_000;

/**
 * Envia um arquivo direto do navegador para o Supabase Storage (com progresso e tempo limite).
 * Não passa pela Vercel, então não sofre o limite de 4,5 MB das funções.
 * Lança um erro com mensagem em português se o envio falhar.
 */
export async function uploadFile(
  file: File | Blob,
  folder: string,
  originalName?: string,
  onProgress?: (pct: number) => void,
): Promise<UploadedFile> {
  if (!isSupabaseConfigured) {
    throw new Error("Supabase não está configurado neste ambiente.");
  }

  const name = originalName || (file instanceof File ? file.name : "arquivo");
  const ext = name.split(".").pop()?.toLowerCase() || "";
  const mime = file.type || EXT_TYPES[ext] || "application/octet-stream";
  const isImage = mime.startsWith("image/");
  const isVideo = mime.startsWith("video/");
  const isPdf = mime === "application/pdf";

  let body: Blob = file;
  let finalName = name;
  if (isImage && file instanceof File) {
    body = await compressImage(file);
    if (body !== file) finalName = name.replace(/\.[^.]+$/, "") + ".jpg";
  }

  if (body.size > MAX_FILE_BYTES) {
    throw new Error(`"${name}" tem ${(body.size / 1024 / 1024).toFixed(1)} MB. O limite é 50 MB por arquivo.`);
  }

  const path = `${folder}/${safeName(finalName)}`;
  await enviarComProgresso(path, body, body.type || mime, onProgress);

  const { data } = supabase.storage.from(BUCKET).getPublicUrl(path);
  return { url: data.publicUrl, type: isImage ? "image" : isVideo ? "video" : isPdf ? "pdf" : "document" };
}

async function enviarComProgresso(path: string, body: Blob, contentType: string, onProgress?: (pct: number) => void) {
  const base = import.meta.env.VITE_SUPABASE_URL as string;
  const key = import.meta.env.VITE_SUPABASE_ANON_KEY as string;
  const { data: { session } } = await supabase.auth.getSession();

  await new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    xhr.open("POST", `${base}/storage/v1/object/${BUCKET}/${encoded}`);
    xhr.setRequestHeader("apikey", key);
    // Logado (editor de laudos) usa o token da sessão; o formulário público vai só com a chave pública.
    if (session?.access_token) xhr.setRequestHeader("Authorization", `Bearer ${session.access_token}`);
    else if (key.startsWith("eyJ")) xhr.setRequestHeader("Authorization", `Bearer ${key}`);
    xhr.setRequestHeader("Content-Type", contentType);
    xhr.setRequestHeader("cache-control", "max-age=31536000");
    xhr.setRequestHeader("x-upsert", "false");

    let parado: ReturnType<typeof setTimeout>;
    const vigiar = () => {
      clearTimeout(parado);
      parado = setTimeout(() => xhr.abort(), STALL_MS);
    };
    xhr.upload.onprogress = (e) => {
      vigiar();
      if (e.lengthComputable && onProgress) onProgress(Math.min(99, Math.round((e.loaded / e.total) * 100)));
    };
    xhr.onload = () => {
      clearTimeout(parado);
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.(100);
        return resolve();
      }
      let msg = `Erro ${xhr.status}`;
      try { const j = JSON.parse(xhr.responseText); msg = j.message || j.error || msg; } catch { /* resposta não-JSON */ }
      if (xhr.status === 413) msg = "payload too large";
      reject(new Error(friendlyError(msg)));
    };
    xhr.onerror = () => { clearTimeout(parado); reject(new Error("Sem conexão com a internet. Toque em Tentar de novo.")); };
    xhr.onabort = () => reject(new Error("O envio parou (internet lenta ou instável). Toque em Tentar de novo."));
    vigiar();
    xhr.send(body);
  });
}
