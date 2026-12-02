import { useMemo, type ReactNode } from 'react';
import { BillingSettings, SettingsGroup } from '../billing/SettingsScreen.tsx';
import { createBillingWriter } from '../billing/http-transport.ts';
import { AppShell } from '../shell/AppShell.tsx';
import { Icon } from '../shell/icons.tsx';
import type { SettingsRoute } from '../shell/routes.ts';
import { AppearanceSection } from '../theme/AppearanceSection.tsx';
import { useDocumentTitle } from '../ui/document-title.ts';
import { settingsModel } from './sections.ts';
import { BackupSettings } from './BackupSettings.tsx';

export function SettingsPage({ route, backHref, jobCount, estimateSettings }: {
  route: SettingsRoute;
  backHref: string;
  jobCount: number;
  estimateSettings?: ReactNode;
}) {
  const estimates = Boolean(estimateSettings);
  const model = settingsModel(route.section, { estimates });
  const section = model.current;
  const backup = section.id === 'backup';
  const [group] = section.groups;
  const send = useMemo(createBillingWriter, []);
  useDocumentTitle(`Settings · ${section.label}`, 1);

  return (
    <AppShell route={route} jobId="" stage={{ hasEstimate: false, accepted: false }} jobCount={jobCount}
      title={section.label} settings={{ estimates, backHref }}>
      {route.section === null ? (
        <nav className="settings-mobile-list" aria-label="Settings sections">
          {model.sections.map(({ id, icon, label, href }) => (
            <a key={id} className="settings-section-link" href={href}>
              <Icon name={icon} />
              <span>{label}</span>
              <Icon name="forward" />
            </a>
          ))}
        </nav>
      ) : null}
      <section className="settings-page" aria-label={backup ? section.label : undefined}
        aria-labelledby={backup ? undefined : 'settings-section-name'}>
        {!backup ? <header className="settings-section-heading">
          <h2 id="settings-section-name">{section.label}</h2>
          <p>{section.description}</p>
        </header> : null}
        {backup ? <BackupSettings /> :
          <BillingSettings send={send} section={section.id === 'estimates' || section.id === 'appearance' ? null : section} />}
        {section.id === 'estimates' ? <SettingsGroup group={group}>{estimateSettings}</SettingsGroup> : null}
        {section.id === 'appearance' ? <SettingsGroup group={group}><AppearanceSection /></SettingsGroup> : null}
      </section>
    </AppShell>
  );
}
