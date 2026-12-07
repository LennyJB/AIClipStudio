import { useEffect } from 'react';
import { HealthProvider, JobsProvider, RecordingsProvider, useRecordings } from './app/data';
import { href, navigate, useRoute, type Route } from './app/router';
import { Shell } from './app/Shell';
import { WorkflowProvider } from './app/WorkflowContext';
import { EditorPage } from './editor/EditorPage';
import { Dashboard } from './pages/Dashboard';
import { RecordingWorkspace } from './pages/RecordingWorkspace';
import { Recordings } from './components/Recordings';
import { JobsPage, LibraryPage, NotFound, ProfilesPage, SettingsPage } from './pages/SimplePages';
import { ToastProvider } from './ui/components';

export function App() {
  return (
    <HealthProvider>
      <RecordingsProvider>
        <JobsProvider>
          <WorkflowProvider>
            <ToastProvider>
              <Routed />
            </ToastProvider>
          </WorkflowProvider>
        </JobsProvider>
      </RecordingsProvider>
    </HealthProvider>
  );
}

function Routed() {
  const route = useRoute();
  const { activeId, setActiveId } = useRecordings();
  // Ouvrir un enregistrement le rend actif (barre latérale, barre supérieure).
  const openId = route.page === 'recording' ? route.id : null;
  useEffect(() => {
    if (openId && openId !== activeId) setActiveId(openId);
  }, [openId, activeId, setActiveId]);
  return (
    <Shell route={route}>
      <Page route={route} />
    </Shell>
  );
}

function Page({ route }: { route: Route }) {
  const { activeId } = useRecordings();
  switch (route.page) {
    case 'dashboard':
      return <Dashboard />;
    case 'recordings':
      return <Recordings />;
    case 'recording':
      return <RecordingWorkspace recordingId={route.id} step={route.step} />;
    case 'editor':
      return (
        <EditorPage
          key={route.projectId}
          projectId={route.projectId}
          onClose={() =>
            navigate(activeId ? href.recording(activeId, 'montage') : href.dashboard())
          }
        />
      );
    case 'profiles':
      return <ProfilesPage />;
    case 'library':
      return <LibraryPage />;
    case 'jobs':
      return <JobsPage />;
    case 'settings':
      return <SettingsPage />;
    default:
      return <NotFound />;
  }
}
