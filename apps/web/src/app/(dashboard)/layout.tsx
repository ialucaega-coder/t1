import { Sidebar } from '@/components/dashboard/Sidebar';
import { Header } from '@/components/dashboard/Header';
import { LazyWebChat } from '@/components/chat/LazyWebChat';
import { ToastProvider } from '@/components/common/Toast';
import { RouteGuard } from '@/components/dashboard/RouteGuard';
import { EmailVerificationBanner } from '@/components/auth/EmailVerificationBanner';

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <ToastProvider>
      <div className="min-h-screen bg-surface">
        <Sidebar />
        <main className="lg:ml-60">
          <Header />
          <div className="p-4 pt-16 lg:p-8 lg:pt-8 animate-fade-in">
            <EmailVerificationBanner />
            <RouteGuard>{children}</RouteGuard>
          </div>
        </main>
        <LazyWebChat />
      </div>
    </ToastProvider>
  );
}
