// Settings: a list of sections at the left, the open section at the right, both named by the address.
import type { ComponentType } from "react";
import { Page } from "../kit/index.tsx";
import { href, type Route } from "../state.ts";
import { BackupsSection } from "./backups.tsx";
import { ConvertersSection } from "./converters.tsx";
import { GuardrailsSection, LibrarySection, ModelSection, PerformanceSection, PrivacySection } from "./sections.tsx";
import "./settings.css";

const SECTIONS: { id: string; label: string; view: ComponentType }[] = [
  { id: "library", label: "Library", view: LibrarySection },
  { id: "guardrails", label: "Guardrails", view: GuardrailsSection },
  { id: "performance", label: "Performance", view: PerformanceSection },
  { id: "converters", label: "Converters", view: ConvertersSection },
  { id: "model", label: "Model", view: ModelSection },
  { id: "backups", label: "Backups", view: BackupsSection },
  { id: "privacy", label: "Privacy", view: PrivacySection },
];

export default function SettingsView({ route }: { route: Route }) {
  const open = SECTIONS.find((section) => section.id === route.path[0]) ?? SECTIONS[0];
  const Section = open.view;
  return (
    <Page title="Settings">
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Sections of the settings">
          {SECTIONS.map(({ id, label }) => (
            <a key={id} href={href("settings", [id])} aria-current={id === open.id ? "page" : undefined}>
              {label}
            </a>
          ))}
        </nav>
        <div className="settings-content">
          <Section />
        </div>
      </div>
    </Page>
  );
}
