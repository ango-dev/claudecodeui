import { lazy } from 'react';
import type { ReactNode } from 'react';

import { IS_PLATFORM } from '@/shared/utils';
import { useAuth } from '@/modules/auth/context/AuthContext';
import AuthLoadingScreen from '@/modules/auth/AuthLoadingScreen';
import LoginForm from '@/modules/auth/LoginForm';
import SetupForm from '@/modules/auth/SetupForm';
import { LazyPanel } from '@/shared/ui';

// Onboarding runs once per install, so it is not part of the app shell.
const Onboarding = lazy(() => import('@/modules/onboarding').then((module) => ({ default: module.Onboarding })));

type ProtectedRouteProps = {
  children: ReactNode;
};

/** Used by App to gate the routed application behind setup, login and onboarding. */
export default function ProtectedRoute({ children }: ProtectedRouteProps) {
  const { user, isLoading, needsSetup, hasCompletedOnboarding, refreshOnboardingStatus } = useAuth();

  if (isLoading) {
    return <AuthLoadingScreen />;
  }

  if (IS_PLATFORM) {
    if (!hasCompletedOnboarding) {
      return (
        <LazyPanel fallback={<AuthLoadingScreen />}>
          <Onboarding onComplete={refreshOnboardingStatus} />
        </LazyPanel>
      );
    }

    return <>{children}</>;
  }

  if (needsSetup) {
    return <SetupForm />;
  }

  if (!user) {
    return <LoginForm />;
  }

  if (!hasCompletedOnboarding) {
    return (
      <LazyPanel fallback={<AuthLoadingScreen />}>
        <Onboarding onComplete={refreshOnboardingStatus} />
      </LazyPanel>
    );
  }

  return <>{children}</>;
}
