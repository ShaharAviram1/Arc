import { Link, Navigate, Outlet } from 'react-router-dom'
import { AuthPending } from '@/components/RequireAuth'
import { useMe } from '@/lib/auth'
import { PAGE_TITLE } from '@/components/ui'

/**
 * Admin-only gate. A signed-in non-admin gets a 403-style page rather than a
 * redirect: bouncing them somewhere else would look like the link was broken,
 * when the truthful answer is "you are logged in, just not allowed here".
 */
export function RequireAdmin() {
  const { data: me, isPending } = useMe()

  if (isPending) return <AuthPending />
  if (!me) return <Navigate to="/login" replace />

  if (me.role !== 'admin') {
    return (
      <section>
        <h1 className={PAGE_TITLE}>Admins only</h1>
        <p className="mt-2 text-sm leading-relaxed text-soft">
          This page is limited to administrators. Ask an admin if you need access.
        </p>
        <Link className="mt-6 inline-block text-sm text-accent hover:underline" to="/">
          Back to home
        </Link>
      </section>
    )
  }

  return <Outlet />
}
