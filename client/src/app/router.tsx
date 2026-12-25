import { createBrowserRouter, type To } from 'react-router-dom'
import { Layout } from '@/components/Layout'
import { RequireAdmin } from '@/components/RequireAdmin'
import { RequireAuth } from '@/components/RequireAuth'
import { RouteError } from '@/components/RouteError'
import { Account } from '@/pages/Account'
import { Admin } from '@/pages/Admin'
import { Downloads } from '@/pages/Downloads'
import { ForgotPassword } from '@/pages/ForgotPassword'
import { Home } from '@/pages/Home'
import { Invite } from '@/pages/Invite'
import { List } from '@/pages/List'
import { Login } from '@/pages/Login'
import { Mal } from '@/pages/Mal'
import { NotFound } from '@/pages/NotFound'
import { Player } from '@/pages/Player'
import { Recs } from '@/pages/Recs'
import { ResetPassword } from '@/pages/ResetPassword'
import { Review } from '@/pages/Review'
import { Schedule } from '@/pages/Schedule'
import { Search } from '@/pages/Search'
import { Show } from '@/pages/Show'
import { prefersReducedMotion, supportsViewTransitions } from '@/lib/motion'

export const routes = [
  // Auth pages render without the sidebar chrome and without a session. They
  // sit outside the layout, so they need their own error boundary — otherwise
  // a throw here escapes to the router's blank default page.
  { path: '/login', element: <Login />, errorElement: <RouteError /> },
  { path: '/invite/:token', element: <Invite />, errorElement: <RouteError /> },
  // Password reset (M22, spec FR-E2). The bare `/reset-password` is where the
  // page leaves the address bar once it has read the token, so a reload lands
  // on a page that says to open the link again rather than on a 404.
  { path: '/forgot-password', element: <ForgotPassword />, errorElement: <RouteError /> },
  { path: '/reset-password/:token', element: <ResetPassword />, errorElement: <RouteError /> },
  { path: '/reset-password', element: <ResetPassword />, errorElement: <RouteError /> },
  {
    // Everything below needs a session (spec §7: all API routes are behind
    // auth, so an unauthenticated app shell would only render errors).
    element: <RequireAuth />,
    children: [
      // The player is full-bleed: a sidebar beside a video is a distraction,
      // and the page's own keyboard shortcuts (FR-S6) should own the window.
      // It stays inside the auth gate — media is behind a session — but is a
      // sibling of the layout rather than a child of it.
      { path: '/watch/:episodeId', element: <Player />, errorElement: <RouteError /> },
      {
        element: <Layout />,
        errorElement: <RouteError />,
        children: [
          { path: '/', element: <Home /> },
          { path: '/schedule', element: <Schedule /> },
          { path: '/search', element: <Search /> },
          { path: '/list', element: <List /> },
          { path: '/anime/:id', element: <Show /> },
          { path: '/mal', element: <Mal /> },
          { path: '/recs', element: <Recs /> },
          // Episodes kept on this device (FR-S9). Everything on it is read from
          // the device, so it is where an offline launch points.
          { path: '/downloads', element: <Downloads /> },
          // Review is per-user in phase 1 (spec §2: users resolve review items
          // for their own shows); only /admin is role-gated.
          { path: '/review', element: <Review /> },
          // Change password (M22, FR-E4), from the account sheet.
          { path: '/account', element: <Account /> },
          {
            element: <RequireAdmin />,
            children: [{ path: '/admin', element: <Admin /> }],
          },
          { path: '*', element: <NotFound /> },
        ],
      },
    ],
  },
]

type DataRouter = ReturnType<typeof createBrowserRouter>

/** The player's own route: full-bleed, and out of the route cross-fade. */
const PLAYER_PATH = /^\/watch(\/|$)/

/** The path part of a navigation target, or `null` when it names none. */
function pathOf(to: To): string | null {
  if (typeof to === 'string') return to.split(/[?#]/, 1)[0] ?? ''
  return to.pathname ?? null
}

/**
 * Whether a route change from the path `from` to the path `to` may run the
 * route cross-fade at all (spec §5 "Motion": pages cross-fade with a small
 * rise, the player excepted). No where the browser has no same-document view
 * transitions (jsdom, Safari before 18), for a viewer who asks for reduced
 * motion, into or out of the player, and when the path does not change (a
 * search being refined, a schedule week: the same page updating).
 */
function transitionAllowed(from: string, to: string): boolean {
  if (!supportsViewTransitions() || prefersReducedMotion()) return false
  if (to === '' || to === from) return false
  return !PLAYER_PATH.test(from) && !PLAYER_PATH.test(to)
}

/** {@link transitionAllowed} for a navigation target, as `router.navigate` gets it. */
export function routeTransitionFor(from: string, to: To): boolean {
  const path = pathOf(to)
  return path !== null && transitionAllowed(from, path)
}

type Subscriber = Parameters<DataRouter['subscribe']>[0]

/**
 * The View Transitions wrapper (M22), in two halves.
 *
 * **Asking** — every in-app push or replace (a link, a `navigate()`) goes
 * through `router.navigate`, so asking for `viewTransition` there covers
 * every page's links without each one opting in: on when
 * {@link routeTransitionFor} says so, off otherwise. `replace`, `state` and
 * the rest pass through; a caller that sets `viewTransition` itself is left
 * to it; history steps (`navigate(-1)`) pass through untouched.
 *
 * **Guarding** — react-router also starts transitions by itself on a POP (the
 * browser's Back and Forward, `navigate(-1)`): it remembers, per pathname,
 * every path a transition left from (in `sessionStorage`), and on a POP runs
 * one whenever the destination has any such record — so Back from the player
 * to a page that once faded would fade over the video. `RouterProvider`
 * learns of a transition through `router.subscribe`, so every subscriber
 * here is handed the update with its `viewTransitionOpts` removed unless
 * {@link transitionAllowed} agrees. That makes the rules absolute, POP
 * included and a caller's own `viewTransition` included: never into or out
 * of the player, never under reduced motion, never for a query-only change.
 * Back and Forward between two ordinary pages still fade when react-router
 * offers it (a path that faded on the way there).
 */
export function withRouteTransitions<R extends DataRouter>(router: R): R {
  const navigate = router.navigate.bind(router)
  const wrapped = (to: To | number | null, options?: Parameters<DataRouter['navigate']>[1]) => {
    if (typeof to === 'number') return navigate(to)
    if (to === null || options?.viewTransition !== undefined) return navigate(to, options)
    return navigate(to, {
      ...options,
      viewTransition: routeTransitionFor(router.state.location.pathname, to),
    })
  }
  router.navigate = wrapped

  const subscribe = router.subscribe.bind(router)
  router.subscribe = (subscriber: Subscriber) =>
    subscribe((state, options) => {
      const transition = options.viewTransitionOpts
      if (
        transition === undefined ||
        transitionAllowed(transition.currentLocation.pathname, transition.nextLocation.pathname)
      ) {
        subscriber(state, options)
        return
      }
      subscriber(state, { ...options, viewTransitionOpts: undefined })
    })
  return router
}

export const router = withRouteTransitions(createBrowserRouter(routes))
