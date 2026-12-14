import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useTheme } from '@/shared/context/ThemeContext';
import { api } from '@/shared/api';
import { setNotificationSoundEnabled } from '@/shared/utils';
import {
  readCodeEditorSettings,
  writeCodeEditorSettings,
} from '@/shared/codeEditorSettings';
import {
  readUserPreference,
  writeUserPreferences,
} from '@/shared/userSettings';
import { useProviderAuthStatus } from '@/modules/provider-auth';
import { PROVIDER_PERMISSION_PREFERENCE_KEYS } from '@/shared/constants';
import type { AgentPermissionPreferences, AgentProvider, AgentToolsSettingsState, ClaudePermissionsState, CodeEditorSettingsState, CursorPermissionsState, NotificationPreferencesState, ProjectSortOrder, SettingsMainTab } from '@/shared/types';

const DEFAULT_CURSOR_PERMISSIONS: CursorPermissionsState = {
  allowedCommands: [],
  disallowedCommands: [],
  skipPermissions: false,
};

type ThemeContextValue = {
  isDarkMode: boolean;
  toggleDarkMode: () => void;
};

type UseSettingsControllerArgs = {
  isOpen: boolean;
  initialTab: string;
};

type ClaudeSettingsStorage = {
  allowedTools?: string[];
  disallowedTools?: string[];
  skipPermissions?: boolean;
  projectSortOrder?: ProjectSortOrder;
};

type CursorSettingsStorage = {
  allowedCommands?: string[];
  disallowedCommands?: string[];
  skipPermissions?: boolean;
};

/**
 * Codex's and Antigravity's stored permission preference. Codex's used to hold
 * a `permissionMode` that nothing read (each chat takes its mode from the
 * composer); it is dropped on the next save.
 */
type AgentToolsSettingsStorage = {
  skipPermissions?: boolean;
};

/** The agents whose "Skip permission prompts" lives in its own preference rather than in claudePermissions. */
type ToolsSettingsAgent = 'codex' | 'antigravity';
type AgentToolsSettingsByAgent = Record<ToolsSettingsAgent, AgentToolsSettingsState>;

const TOOLS_SETTINGS_AGENTS: ToolsSettingsAgent[] = ['codex', 'antigravity'];

type NotificationPreferencesResponse = {
  success?: boolean;
  preferences?: NotificationPreferencesState;
};

type ActiveLoginProvider = AgentProvider | '';

const KNOWN_MAIN_TABS: SettingsMainTab[] = ['agents', 'appearance', 'git', 'api', 'tasks', 'browser', 'notifications', 'plugins', 'about'];

const normalizeMainTab = (tab: string): SettingsMainTab => {
  // Keep backwards compatibility with older callers that still pass "tools".
  if (tab === 'tools') {
    return 'agents';
  }

  return KNOWN_MAIN_TABS.includes(tab as SettingsMainTab) ? (tab as SettingsMainTab) : 'agents';
};

const createDefaultAgentToolsSettings = (): AgentToolsSettingsByAgent => ({
  codex: { skipPermissions: false },
  antigravity: { skipPermissions: false },
});

const toResponseJson = async <T>(response: Response): Promise<T> => response.json() as Promise<T>;

const createEmptyClaudePermissions = (): ClaudePermissionsState => ({
  allowedTools: [],
  disallowedTools: [],
  skipPermissions: false,
});

const createEmptyCursorPermissions = (): CursorPermissionsState => ({
  ...DEFAULT_CURSOR_PERMISSIONS,
});

const createDefaultNotificationPreferences = (): NotificationPreferencesState => ({
  channels: {
    inApp: true,
    webPush: false,
    desktop: false,
    sound: true,
  },
  events: {
    actionRequired: true,
    stop: true,
    error: true,
  },
});

const normalizeNotificationPreferences = (
  preferences?: Partial<NotificationPreferencesState> | null,
): NotificationPreferencesState => {
  const defaults = createDefaultNotificationPreferences();

  return {
    channels: {
      inApp: preferences?.channels?.inApp ?? defaults.channels.inApp,
      webPush: preferences?.channels?.webPush ?? defaults.channels.webPush,
      desktop: preferences?.channels?.desktop ?? defaults.channels.desktop,
      sound: preferences?.channels?.sound ?? defaults.channels.sound,
    },
    events: {
      actionRequired: preferences?.events?.actionRequired ?? defaults.events.actionRequired,
      stop: preferences?.events?.stop ?? defaults.events.stop,
      error: preferences?.events?.error ?? defaults.events.error,
    },
  };
};

/** The settings this dialog auto-saves, as they were loaded or last saved. */
type SettingsSnapshot = {
  claudePermissions: ClaudePermissionsState;
  cursorPermissions: CursorPermissionsState;
  agentToolsSettings: AgentToolsSettingsByAgent;
  projectSortOrder: ProjectSortOrder;
  notificationPreferences: NotificationPreferencesState;
};

/** Compares two snapshots by value; key order is fixed by SettingsSnapshot. */
const settingsSnapshotKey = (snapshot: SettingsSnapshot): string => JSON.stringify([
  snapshot.claudePermissions,
  snapshot.cursorPermissions,
  snapshot.agentToolsSettings,
  snapshot.projectSortOrder,
  snapshot.notificationPreferences,
]);

export function useSettingsController({ isOpen, initialTab }: UseSettingsControllerArgs) {
  const { isDarkMode, toggleDarkMode } = useTheme() as ThemeContextValue;
  const closeTimerRef = useRef<number | null>(null);
  // See loadSettings and the auto-save effect.
  const isLoadingSettingsRef = useRef(false);
  const persistedSettingsKeyRef = useRef<string | null>(null);

  const [activeTab, setActiveTab] = useState<SettingsMainTab>(() => normalizeMainTab(initialTab));
  const [saveStatus, setSaveStatus] = useState<'success' | 'error' | null>(null);
  const [projectSortOrder, setProjectSortOrder] = useState<ProjectSortOrder>('name');
  const [codeEditorSettings, setCodeEditorSettings] = useState<CodeEditorSettingsState>(() => (
    readCodeEditorSettings()
  ));

  const [claudePermissions, setClaudePermissions] = useState<ClaudePermissionsState>(() => (
    createEmptyClaudePermissions()
  ));
  const [cursorPermissions, setCursorPermissions] = useState<CursorPermissionsState>(() => (
    createEmptyCursorPermissions()
  ));
  const [notificationPreferences, setNotificationPreferences] = useState<NotificationPreferencesState>(() => (
    createDefaultNotificationPreferences()
  ));
  // Codex's and Antigravity's "Skip permission prompts", each in its own preference.
  const [agentToolsSettings, setAgentToolsSettings] = useState<AgentToolsSettingsByAgent>(() => (
    createDefaultAgentToolsSettings()
  ));

  const [showLoginModal, setShowLoginModal] = useState(false);
  const [loginProvider, setLoginProvider] = useState<ActiveLoginProvider>('');
  const {
    providerAuthStatus,
    checkProviderAuthStatus,
    refreshProviderAuthStatuses,
  } = useProviderAuthStatus();

  const loadSettings = useCallback(async () => {
    // No auto-save until everything has arrived: the notification preferences
    // come from the server after the rest, and a save in between wrote the
    // defaults over them.
    isLoadingSettingsRef.current = true;
    const loaded: SettingsSnapshot = {
      claudePermissions: createEmptyClaudePermissions(),
      cursorPermissions: createEmptyCursorPermissions(),
      agentToolsSettings: createDefaultAgentToolsSettings(),
      projectSortOrder: 'name',
      notificationPreferences: createDefaultNotificationPreferences(),
    };
    try {
      const savedClaudeSettings = readUserPreference<ClaudeSettingsStorage>('claudePermissions', {});
      loaded.claudePermissions = {
        allowedTools: savedClaudeSettings.allowedTools || [],
        disallowedTools: savedClaudeSettings.disallowedTools || [],
        skipPermissions: Boolean(savedClaudeSettings.skipPermissions),
      };
      loaded.projectSortOrder = readUserPreference<ProjectSortOrder>('projectSortOrder', 'name') === 'date' ? 'date' : 'name';

      const savedCursorSettings = readUserPreference<CursorSettingsStorage>('cursorPermissions', {});
      loaded.cursorPermissions = {
        allowedCommands: savedCursorSettings.allowedCommands || [],
        disallowedCommands: savedCursorSettings.disallowedCommands || [],
        skipPermissions: Boolean(savedCursorSettings.skipPermissions),
      };

      for (const agent of TOOLS_SETTINGS_AGENTS) {
        const saved = readUserPreference<AgentToolsSettingsStorage>(PROVIDER_PERMISSION_PREFERENCE_KEYS[agent], {});
        loaded.agentToolsSettings[agent] = { skipPermissions: saved.skipPermissions === true };
      }

      try {
        const notificationResponse = await api.settings.notificationPreferences();
        if (notificationResponse.ok) {
          const notificationData = await toResponseJson<NotificationPreferencesResponse>(notificationResponse);
          if (notificationData.success && notificationData.preferences) {
            loaded.notificationPreferences = normalizeNotificationPreferences(notificationData.preferences);
          }
        }
      } catch {
        // Defaults stand in.
      }
    } catch (error) {
      console.error('Error loading settings:', error);
    }

    setClaudePermissions(loaded.claudePermissions);
    setCursorPermissions(loaded.cursorPermissions);
    setAgentToolsSettings(loaded.agentToolsSettings);
    setProjectSortOrder(loaded.projectSortOrder);
    setNotificationPreferences(loaded.notificationPreferences);
    // What is on the server now: only a change from this is worth saving.
    persistedSettingsKeyRef.current = settingsSnapshotKey(loaded);
    isLoadingSettingsRef.current = false;
  }, []);

  const openLoginForProvider = useCallback((provider: AgentProvider) => {
    setLoginProvider(provider);
    setShowLoginModal(true);
  }, []);

  const handleLoginComplete = useCallback((exitCode: number) => {
    if (!loginProvider) {
      return;
    }

    void (async () => {
      const authStatus = await checkProviderAuthStatus(loginProvider);

      if (exitCode !== 0) {
        console.warn(`Login process exited with code ${exitCode}; refreshing auth status before setting save status.`);
      }

      setSaveStatus(authStatus.authenticated ? 'success' : 'error');
    })();
  }, [checkProviderAuthStatus, loginProvider]);

  const saveSettings = useCallback(async () => {
    setSaveStatus(null);

    try {
      // One call so the whole dialog's state reaches the server as a single
      // merge-patch rather than four racing requests.
      writeUserPreferences({
        claudePermissions: {
          allowedTools: claudePermissions.allowedTools,
          disallowedTools: claudePermissions.disallowedTools,
          skipPermissions: claudePermissions.skipPermissions,
        },
        projectSortOrder,
        cursorPermissions: {
          allowedCommands: cursorPermissions.allowedCommands,
          disallowedCommands: cursorPermissions.disallowedCommands,
          skipPermissions: cursorPermissions.skipPermissions,
        },
        codexPermissions: { skipPermissions: agentToolsSettings.codex.skipPermissions },
        antigravityPermissions: { skipPermissions: agentToolsSettings.antigravity.skipPermissions },
      });

      const notificationResponse = await api.settings.saveNotificationPreferences(
        notificationPreferences,
      );
      if (!notificationResponse.ok) {
        throw new Error('Failed to save notification preferences');
      }

      setSaveStatus('success');
    } catch (error) {
      console.error('Error saving settings:', error);
      setSaveStatus('error');
    }
  }, [
    claudePermissions.allowedTools,
    claudePermissions.disallowedTools,
    claudePermissions.skipPermissions,
    agentToolsSettings,
    cursorPermissions.allowedCommands,
    cursorPermissions.disallowedCommands,
    cursorPermissions.skipPermissions,
    notificationPreferences,
    projectSortOrder,
  ]);

  // Persist on the user's edit rather than in an effect keyed on the settings
  // object. The effect form also ran on mount, so merely opening this dialog
  // rewrote all four keys — which reset the editor's font size for anyone who
  // had never changed it.
  //
  // The other three keys are merged from storage rather than from the rendered
  // state, so two edits landing in one React batch cannot write the second one
  // on top of a pre-first-edit snapshot. Storage is the newest value because
  // this is the only writer that can be behind — the editor's own wordWrap
  // mirror in useCodeEditorSettings only ever writes back what it just read.
  const updateCodeEditorSetting = useCallback(
    <K extends keyof CodeEditorSettingsState>(key: K, value: CodeEditorSettingsState[K]) => {
      const next = { ...readCodeEditorSettings(), [key]: value };
      setCodeEditorSettings(next);
      writeCodeEditorSettings(next);
    },
    [],
  );

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    setActiveTab(normalizeMainTab(initialTab));
    void loadSettings();
    void refreshProviderAuthStatuses();
  }, [initialTab, isOpen, loadSettings, refreshProviderAuthStatuses]);

  useEffect(() => {
    setNotificationSoundEnabled(notificationPreferences.channels.sound);
  }, [notificationPreferences.channels.sound]);

  // Auto-save permissions, sort order and notifications with debounce, but
  // only an actual edit: opening the dialog used to save (and announce
  // "Settings saved") as its stored values arrived.
  const autoSaveTimerRef = useRef<number | null>(null);
  const settingsKey = settingsSnapshotKey({
    claudePermissions,
    cursorPermissions,
    agentToolsSettings,
    projectSortOrder,
    notificationPreferences,
  });

  useEffect(() => {
    // Nothing to compare against until the stored settings have loaded once.
    if (
      isLoadingSettingsRef.current
      || persistedSettingsKeyRef.current === null
      || settingsKey === persistedSettingsKeyRef.current
    ) {
      return;
    }

    if (autoSaveTimerRef.current !== null) {
      window.clearTimeout(autoSaveTimerRef.current);
    }

    autoSaveTimerRef.current = window.setTimeout(() => {
      persistedSettingsKeyRef.current = settingsKey;
      saveSettings();
    }, 500);

    return () => {
      if (autoSaveTimerRef.current !== null) {
        window.clearTimeout(autoSaveTimerRef.current);
      }
    };
  }, [saveSettings, settingsKey]);

  // Clear save status after 2 seconds
  useEffect(() => {
    if (saveStatus === null) {
      return;
    }

    const timer = window.setTimeout(() => setSaveStatus(null), 2000);
    return () => window.clearTimeout(timer);
  }, [saveStatus]);

  // The Permissions tab edits one shape for every agent; this maps it onto
  // where each agent's preference is stored. Claude's rule lists are its
  // allowed and blocked tools; Codex and Antigravity keep their lists in their
  // own config files (see useAgentPermissionSettings), so only their switch is here.
  const permissionPreferencesByAgent = useMemo<Partial<Record<AgentProvider, AgentPermissionPreferences>>>(() => ({
    claude: {
      skipPermissions: claudePermissions.skipPermissions,
      allow: claudePermissions.allowedTools,
      deny: claudePermissions.disallowedTools,
    },
    codex: { skipPermissions: agentToolsSettings.codex.skipPermissions, allow: [], deny: [] },
    antigravity: { skipPermissions: agentToolsSettings.antigravity.skipPermissions, allow: [], deny: [] },
  }), [agentToolsSettings, claudePermissions]);

  const updatePermissionPreferences = useCallback((agent: AgentProvider, value: AgentPermissionPreferences) => {
    if (agent === 'claude') {
      setClaudePermissions({
        allowedTools: value.allow,
        disallowedTools: value.deny,
        skipPermissions: value.skipPermissions,
      });
      return;
    }
    if (agent === 'codex' || agent === 'antigravity') {
      setAgentToolsSettings((current) => ({ ...current, [agent]: { skipPermissions: value.skipPermissions } }));
    }
  }, []);

  useEffect(() => () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (autoSaveTimerRef.current !== null) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
  }, []);

  return {
    activeTab,
    setActiveTab,
    isDarkMode,
    toggleDarkMode,
    saveStatus,
    projectSortOrder,
    setProjectSortOrder,
    codeEditorSettings,
    updateCodeEditorSetting,
    claudePermissions,
    setClaudePermissions,
    cursorPermissions,
    setCursorPermissions,
    notificationPreferences,
    setNotificationPreferences,
    permissionPreferencesByAgent,
    updatePermissionPreferences,
    providerAuthStatus,
    openLoginForProvider,
    showLoginModal,
    setShowLoginModal,
    loginProvider,
    handleLoginComplete,
  };
}
