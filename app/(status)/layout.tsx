/**
 * Shell for status pages that must render without reaching the database
 * (no app header: it reads the viewer, which is what failed). Pages here
 * read nothing private.
 */
export default function StatusLayout({ children }: LayoutProps<"/">) {
  return (
    <main id="main-content" tabIndex={-1} className="app-main flex-1">
      {children}
    </main>
  );
}
