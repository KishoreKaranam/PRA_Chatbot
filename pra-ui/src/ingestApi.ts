// ingestApi.ts
// Sends one reference document to Ramin's Data Ingestion Pipeline.
// The browser calls "/dip/..." and the Vite proxy forwards it to his server
// (see vite.config.ts), so his code does not need to change.

export const SUPPORTED_EXTENSIONS = ["pdf", "txt", "docx", "xlsx", "csv"];

// The shape of the answer his server sends back
export interface IngestResult {
  ok: boolean;
  document_id?: string | null;
  reason?: string;
  text_extraction?: { status: string; chunks_created?: number };
  image_extraction?: { status: string; reason?: string };
  httpStatus: number; // 200 ok, 400 bad format, 409 duplicate, 500 failed
}

// Is this file type accepted by his server?
export function isSupported(file: File): boolean {
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  return SUPPORTED_EXTENSIONS.includes(ext);
}

// Read a file from the user's computer and turn it into base64 text,
// the same thing his PowerShell script does with [Convert]::ToBase64String
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      // The result looks like "data:application/pdf;base64,JVBERi0x..."
      // His server only wants the part after the comma.
      const dataUrl = reader.result as string;
      resolve(dataUrl.split(",")[1] ?? "");
    };
    reader.onerror = () => reject(new Error("Could not read the file"));
    reader.readAsDataURL(file);
  });
}

// Send one file and wait for his server to finish processing it
export async function ingestReferenceDocument(file: File): Promise<IngestResult> {
  const content = await fileToBase64(file);

  let res: Response;
  try {
    res = await fetch("/dip/ingest-reference-doc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: file.name, content }),
    });
  } catch {
    return { ok: false, reason: "Could not reach the ingestion server", httpStatus: 0 };
  }

  // His server always answers with JSON, but if it is not running,
  // the Vite proxy answers with plain text instead, so we handle both.
  try {
    const data = await res.json();
    return { ...data, httpStatus: res.status };
  } catch {
    return {
      ok: false,
      reason:
        res.status === 502 || res.status === 504
          ? "Ingestion server is not running (port 6666)"
          : `Unexpected response (HTTP ${res.status})`,
      httpStatus: res.status,
    };
  }
}