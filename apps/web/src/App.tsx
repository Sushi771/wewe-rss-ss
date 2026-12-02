import {
  BrowserRouter,
  Navigate,
  Outlet,
  Route,
  Routes,
} from 'react-router-dom';
import Feeds from './pages/feeds';
import Login from './pages/login';
import Accounts from './pages/accounts';
import { BaseLayout } from './layouts/base';
import { TrpcProvider } from './provider/trpc';
import ThemeProvider from './provider/theme';
import DownloadTools from './pages/tools/download-tools';
import Xiaohongshu from './pages/feeds/xiaohongshu';
import { enabledAuthCode, privateOnlineMode } from './utils/env';
import { getAuthCode } from './utils/auth';

function RequireAuth() {
  if (enabledAuthCode && !privateOnlineMode && !getAuthCode()) {
    return <Navigate to="/login" replace />;
  }
  return <Outlet />;
}

function App() {
  return (
    <BrowserRouter basename="/dash">
      <ThemeProvider>
        <TrpcProvider>
          <Routes>
            <Route path="/" element={<BaseLayout />}>
              <Route path="/login" element={<Login />} />
              <Route element={<RequireAuth />}>
                <Route index element={<Feeds />} />
                <Route path="/feeds/:id?" element={<Feeds />} />
                <Route path="/xiaohongshu" element={<Xiaohongshu />} />
                <Route path="/accounts" element={<Accounts />} />
                <Route path="/tools" element={<DownloadTools />} />
                <Route
                  path="/tools/article-download"
                  element={<DownloadTools />}
                />
                <Route
                  path="/tools/xiaohongshu-download"
                  element={<DownloadTools />}
                />
                <Route path="*" element={<Navigate to="/feeds" replace />} />
              </Route>
            </Route>
          </Routes>
        </TrpcProvider>
      </ThemeProvider>
    </BrowserRouter>
  );
}

export default App;
