// IngestPage.tsx
// A page for sending reference documents to Ramin's ingestion pipeline.
// Files are sent one at a time, because his server takes one document per request.

import { useRef, useState } from "react";
import { UploadCloud, FileText, CheckCircle2, AlertTriangle, XCircle, Loader2, X } from "lucide-react";
import { ingestReferenceDocument, isSupported, SUPPORTED_EXTENSIONS } from "../ingestApi";
import "./IngestPage.css";

// Every file in the list is in one of these states
type Status = "waiting" | "processing" | "done" | "duplicate" | "failed" | "unsupported";

interface Item {
  id: number;
  file: File;
  status: Status;
  message: string;
}

let nextId = 1;

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function IngestPage() {
  const [items, setItems] = useState<Item[]>([]);
  const [running, setRunning] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  // Change one item in the list without touching the others
  function update(id: number, changes: Partial<Item>) {
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, ...changes } : it)));
  }

  // Add chosen or dropped files to the list (wrong types are marked straight away)
  function addFiles(fileList: FileList | null) {
    if (!fileList) return;
    const added: Item[] = Array.from(fileList).map((file) => {
      const ok = isSupported(file);
      return {
        id: nextId++,
        file,
        status: ok ? "waiting" : "unsupported",
        message: ok ? "Ready to upload" : `Not supported. Allowed: ${SUPPORTED_EXTENSIONS.join(", ")}`,
      };
    });
    setItems((prev) => [...prev, ...added]);
  }

  function remove(id: number) {
    setItems((prev) => prev.filter((it) => it.id !== id));
  }

  // Send the waiting files one by one and show each result
  async function uploadAll() {
    setRunning(true);
    const toSend = items.filter((it) => it.status === "waiting");
    for (const item of toSend) {
      update(item.id, { status: "processing", message: "Processing… this can take a few minutes" });
      const result = await ingestReferenceDocument(item.file);

      if (result.ok) {
        const chunks = result.text_extraction?.chunks_created ?? 0;
        const images = result.image_extraction?.status ?? "skipped";
        update(item.id, { status: "done", message: `Ingested: ${chunks} chunks created (images: ${images})` });
      } else if (result.httpStatus === 409) {
        update(item.id, { status: "duplicate", message: "Already ingested (same file or same name)" });
      } else {
        update(item.id, { status: "failed", message: result.reason ?? "Failed" });
      }
    }
    setRunning(false);
  }

  const waitingCount = items.filter((it) => it.status === "waiting").length;

  return (
    <div className="ingest-page">
      <h2 className="ingest-page__title">Ingest reference documents</h2>
      <p className="ingest-page__subtitle">
        Documents are split into chunks and stored in the reference document database. Duplicates are rejected.
      </p>

      {/* Drop zone: click to choose files, or drag them in */}
      <div
        className={`ingest-drop ${dragOver ? "ingest-drop--active" : ""}`}
        onClick={() => !running && inputRef.current?.click()}
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => { e.preventDefault(); setDragOver(false); if (!running) addFiles(e.dataTransfer.files); }}
      >
        <UploadCloud size={32} />
        <div>Drag files here or <strong>click to choose</strong></div>
        <div className="ingest-drop__hint">{SUPPORTED_EXTENSIONS.join(", ").toUpperCase()}</div>
        <input
          ref={inputRef}
          type="file"
          multiple
          accept={SUPPORTED_EXTENSIONS.map((e) => "." + e).join(",")}
          style={{ display: "none" }}
          onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }}
        />
      </div>

      {/* The list of files and their status */}
      {items.length > 0 && (
        <ul className="ingest-list">
          {items.map((it) => (
            <li key={it.id} className={`ingest-item ingest-item--${it.status}`}>
              <span className="ingest-item__icon">
                {it.status === "waiting" && <FileText size={18} />}
                {it.status === "processing" && <Loader2 size={18} className="ingest-spin" />}
                {it.status === "done" && <CheckCircle2 size={18} />}
                {it.status === "duplicate" && <AlertTriangle size={18} />}
                {(it.status === "failed" || it.status === "unsupported") && <XCircle size={18} />}
              </span>
              <span className="ingest-item__name">
                {it.file.name} <span className="ingest-item__size">{formatSize(it.file.size)}</span>
                <span className="ingest-item__message">{it.message}</span>
              </span>
              {!running && it.status !== "processing" && (
                <button className="ingest-item__remove" onClick={() => remove(it.id)} title="Remove from list">
                  <X size={16} />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      <button className="ingest-upload-btn" onClick={uploadAll} disabled={running || waitingCount === 0}>
        {running ? "Uploading…" : `Upload ${waitingCount} file${waitingCount === 1 ? "" : "s"}`}
      </button>
    </div>
  );
}
