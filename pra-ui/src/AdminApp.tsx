// AdminApp.tsx
// The admin area of the PRA app, opened at /admin.
// Business analysts use the chatbot at "/"; curators use this page to ingest documents.
// Access control (who may open /admin) will be added in a later step.

import { ArrowLeft } from "lucide-react";
import { IngestPage } from "./components/IngestPage";
import "./AdminApp.css";

export default function AdminApp() {
  return (
    <div className="admin-layout">
      <header className="admin-header">
        <div className="admin-header__text">
          <div className="admin-header__title">PRA Admin</div>
          <div className="admin-header__subtitle">Document ingestion for the Payment Reference Architecture</div>
        </div>
        <a className="admin-header__back" href="/">
          <ArrowLeft size={15} /> Back to chatbot
        </a>
      </header>
      <main className="admin-main">
        <IngestPage />
      </main>
    </div>
  );
}
