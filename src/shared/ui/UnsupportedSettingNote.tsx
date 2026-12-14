import { Info } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/shared/utils';

type UnsupportedSettingNoteProps = {
  /** Key under `settings:agents.unsupported`, from the server's capability matrix. */
  reason: string;
  className?: string;
  id?: string;
};

/**
 * The one-line "why is this disabled" note under a control an agent cannot
 * offer. Used by the settings module's Agents tab (permissions, sessions,
 * skills) and by the MCP module's server list and form, so every disabled
 * control on Settings -> Agents is explained the same way.
 */
export function UnsupportedSettingNote({ reason, className, id }: UnsupportedSettingNoteProps) {
  const { t } = useTranslation('settings');
  return (
    <p
      id={id}
      data-testid="unsupported-setting-note"
      className={cn('flex items-start gap-1.5 text-xs text-muted-foreground', className)}
    >
      <Info className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />
      <span>{t(`agents.unsupported.${reason}`)}</span>
    </p>
  );
}
