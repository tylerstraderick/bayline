import { Navigate, Outlet, Route, Routes, useLocation } from 'react-router';
import { Loading } from './components/common';
import { BookingEditPage, DiaryPage } from './pages/diary';
import { CustomerFormPage, CustomerPage, CustomersPage } from './pages/customers';
import { CustomerSmsPage } from './pages/customer-sms';
import { ReminderFormPage, RemindersPage } from './pages/reminders';
import { EmployeeFormPage, EmployeePage, TeamPage } from './pages/team';
import { AbsenceCalendarPage, AbsenceRedirect } from './pages/team-absence';
import { RotaPage } from './pages/team-rota';
import { DashboardPage } from './pages/dashboard';
import { DocumentPrintPage } from './pages/document-print';
import { PurchaseOrderFormPage, PurchaseOrderPage, PurchaseOrdersPage } from './pages/purchase-orders';
import { NewSupplierInvoicePage, SupplierInvoicePage, SupplierInvoicesPage } from './pages/supplier-invoices';
import { StockFormPage, StockItemPage, StockPage } from './pages/stock';
import { MoneyPage } from './pages/money';
import { OrderPartsPage } from './pages/supplier-connections';
import { SupplierFormPage, SuppliersPage } from './pages/suppliers';
import { EstimateFormPage, EstimatePage, EstimatesPage, NewEstimatePage } from './pages/estimates';
import { InvoicePage, InvoicesPage } from './pages/invoices';
import { JobCardPage } from './pages/job-card';
import { LoginPage } from './pages/login';
import { NotFoundPage, NotPortedPage, SearchPage } from './pages/misc';
import { VehicleFormPage, VehiclePage, VehiclesPage } from './pages/vehicles';
import { WorkshopBoardPage } from './pages/workshop-board';
import { SignedInProvider, useSessionQuery } from './session';

// Sections still on the PHP app. Remove an entry when its module is ported (see MIGRATION.md).
const NOT_PORTED: { path: string; title: string; activeNav?: string }[] = [
  { path: 'settings/*', title: 'Settings', activeNav: '/settings' },
  { path: 'profile', title: 'My profile', activeNav: '' },
];

export function App() {
  const session = useSessionQuery();
  if (session.isPending) return <Loading />;
  if (session.isError) {
    return (
      <div className="empty-state" role="alert">
        <h3>Bayline could not be reached.</h3>
        <p>Check your connection and refresh the page.</p>
      </div>
    );
  }
  const { user, company, features } = session.data;

  return (
    <Routes>
      <Route path="/login" element={user ? <RedirectAfterLogin /> : <LoginPage />} />
      <Route element={user && company ? <SignedInRoutes user={user} company={company} features={features} /> : <RedirectToLogin />}>
        <Route index element={<Navigate to="/dashboard" replace />} />
        <Route path="dashboard" element={<DashboardPage />} />
        <Route path="diary" element={<DiaryPage />} />
        <Route path="bookings/:id/edit" element={<BookingEditPage />} />
        <Route path="customers" element={<CustomersPage />} />
        <Route path="customers/new" element={<CustomerFormPage />} />
        <Route path="customers/:id" element={<CustomerPage />} />
        <Route path="customers/:id/edit" element={<CustomerFormPage />} />
        <Route path="customers/:id/sms" element={<CustomerSmsPage />} />
        <Route path="reminders" element={<RemindersPage />} />
        <Route path="reminders/new" element={<ReminderFormPage />} />
        <Route path="reminders/:id/edit" element={<ReminderFormPage />} />
        <Route path="team" element={<TeamPage />} />
        <Route path="team/new" element={<EmployeeFormPage />} />
        <Route path="team/absence" element={<AbsenceCalendarPage />} />
        <Route path="team/holidays" element={<AbsenceRedirect type="holiday" />} />
        <Route path="team/sickness" element={<AbsenceRedirect type="sickness" />} />
        <Route path="team/rota" element={<RotaPage />} />
        <Route path="team/:id" element={<EmployeePage />} />
        <Route path="team/:id/edit" element={<EmployeeFormPage />} />
        <Route path="vehicles" element={<VehiclesPage />} />
        <Route path="vehicles/new" element={<VehicleFormPage />} />
        <Route path="vehicles/:id" element={<VehiclePage />} />
        <Route path="vehicles/:id/edit" element={<VehicleFormPage />} />
        <Route path="estimates" element={<EstimatesPage />} />
        <Route path="estimates/new" element={<NewEstimatePage />} />
        <Route path="estimates/:id" element={<EstimatePage />} />
        <Route path="estimates/:id/edit" element={<EstimateFormPage />} />
        <Route path="job-cards/:bookingId" element={<JobCardPage />} />
        <Route path="documents/:type/:id/print" element={<DocumentPrintPage />} />
        <Route path="stock" element={<StockPage />} />
        <Route path="stock/new" element={<StockFormPage />} />
        <Route path="stock/suppliers" element={<SuppliersPage />} />
        <Route path="stock/suppliers/new" element={<SupplierFormPage />} />
        <Route path="stock/suppliers/:id/edit" element={<SupplierFormPage />} />
        <Route path="stock/purchase-orders" element={<PurchaseOrdersPage />} />
        <Route path="stock/purchase-orders/new" element={<PurchaseOrderFormPage />} />
        <Route path="stock/purchase-orders/:id" element={<PurchaseOrderPage />} />
        <Route path="stock/purchase-orders/:id/edit" element={<PurchaseOrderFormPage />} />
        <Route path="stock/order-parts" element={<OrderPartsPage />} />
        <Route path="stock/invoices" element={<SupplierInvoicesPage />} />
        <Route path="stock/invoices/new" element={<NewSupplierInvoicePage />} />
        <Route path="stock/invoices/:id" element={<SupplierInvoicePage />} />
        <Route path="stock/:id" element={<StockItemPage />} />
        <Route path="stock/:id/edit" element={<StockFormPage />} />
        <Route path="workshop-board" element={<WorkshopBoardPage />} />
        <Route path="money" element={<MoneyPage />} />
        <Route path="invoices" element={<InvoicesPage />} />
        <Route path="invoices/:id" element={<InvoicePage />} />
        <Route path="search" element={<SearchPage />} />
        {NOT_PORTED.map((section) => (
          <Route key={section.path} path={section.path} element={<NotPortedPage title={section.title} activeNav={section.activeNav} />} />
        ))}
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}

function SignedInRoutes(props: Parameters<typeof SignedInProvider>[0]['value']) {
  return (
    <SignedInProvider value={props}>
      {/* Remount pages when the user changes so no state leaks between accounts. */}
      <Outlet key={props.user.id} />
    </SignedInProvider>
  );
}

/** Once signed in, /login sends the user back to the page that bounced them here. */
function RedirectAfterLogin() {
  const from = (useLocation().state as { from?: string } | null)?.from;
  const safe = from && from.startsWith('/') && !from.startsWith('//') && !from.startsWith('/login');
  return <Navigate to={safe ? from : '/dashboard'} replace />;
}

function RedirectToLogin() {
  const location = useLocation();
  return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}` }} />;
}
