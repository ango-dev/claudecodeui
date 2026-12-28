import { useTranslation } from 'react-i18next';

import { cn } from '@/shared/utils';
import type { AgentCategory } from '@/shared/types';

type AgentCategoryTabsSectionProps = {
  categories: AgentCategory[];
  selectedCategory: AgentCategory;
  onSelectCategory: (category: AgentCategory) => void;
};

const CATEGORY_LABEL_KEYS: Record<AgentCategory, string> = {
  account: 'tabs.account',
  model: 'tabs.model',
  permissions: 'tabs.permissions',
  mcp: 'tabs.mcpServers',
  skills: 'tabs.skills',
  sessions: 'tabs.sessions',
};

/** Shorter labels for a phone, where the six tabs otherwise overflow the row. */
const CATEGORY_SHORT_LABEL_KEYS: Partial<Record<AgentCategory, string>> = {
  mcp: 'tabs.mcpServersShort',
};

/** Rendered by AgentsSettingsTab to switch between the selected agent's categories (the same for every agent). */
export default function AgentCategoryTabsSection({
  categories,
  selectedCategory,
  onSelectCategory,
}: AgentCategoryTabsSectionProps) {
  const { t } = useTranslation('settings');

  return (
    <div className="flex-shrink-0 border-b border-border">
      <div role="tablist" className="flex overflow-x-auto px-2 md:px-4">
        {categories.map((category) => (
          <button
            key={category}
            role="tab"
            aria-selected={selectedCategory === category}
            aria-label={t(CATEGORY_LABEL_KEYS[category])}
            onClick={() => onSelectCategory(category)}
            className={cn(
              'whitespace-nowrap border-b-2 px-4 py-3 text-sm font-medium touch-manipulation transition-colors duration-150 max-md:px-2.5',
              selectedCategory === category
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground',
            )}
          >
            {CATEGORY_SHORT_LABEL_KEYS[category] ? (
              <>
                <span className="md:hidden">{t(CATEGORY_SHORT_LABEL_KEYS[category])}</span>
                <span className="max-md:hidden">{t(CATEGORY_LABEL_KEYS[category])}</span>
              </>
            ) : t(CATEGORY_LABEL_KEYS[category])}
          </button>
        ))}
      </div>
    </div>
  );
}
