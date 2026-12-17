// Minimal ambient declarations for the runtime-provided modules used by desktop/src/plugin.ts.
// Hermes Desktop injects @hermes/plugin-sdk and React at runtime; the plugin does not ship
// @types/react, so only the small surface actually used here is declared.

declare module '@hermes/plugin-sdk' {
  // Reason: host-provided UI components/hooks are runtime-injected and their prop/return
  // contracts are not shipped as TypeScript types in this repository.
  type SdkDynamic = any
  export const PALETTE_AREA: string
  export const ROUTES_AREA: string
  export const SIDEBAR_NAV_AREA: string
  export const STATUSBAR_AREAS: { left: string; right: string }
  export const Button: SdkDynamic
  export const Checkbox: SdkDynamic
  export const Codicon: SdkDynamic
  export const Dialog: SdkDynamic
  export const DialogContent: SdkDynamic
  export const DialogDescription: SdkDynamic
  export const DialogFooter: SdkDynamic
  export const DialogHeader: SdkDynamic
  export const DialogTitle: SdkDynamic
  export const GlyphSpinner: SdkDynamic
  export const Input: SdkDynamic
  export const ScrollArea: SdkDynamic
  export const SearchField: SdkDynamic
  export const Select: SdkDynamic
  export const SelectContent: SdkDynamic
  export const SelectItem: SdkDynamic
  export const SelectTrigger: SdkDynamic
  export const SelectValue: SdkDynamic
  export const Switch: SdkDynamic
  export const Textarea: SdkDynamic
  export const host: {
    navigate(path: string): void
    isPortalShell(): boolean
    registerPanelOpener(opener: Record<string, unknown>): SdkDynamic
    revealPane(id: string): void
    paneVisibility(id: string): { get(): boolean; listen(cb: (visible: boolean) => void): () => void }
    openWorkspace(key: string, opts: Record<string, unknown>): SdkDynamic
    notify(...args: SdkDynamic[]): void
  }
  export function useQuery(opts: Record<string, unknown>): {
    data: SdkDynamic
    error: SdkDynamic
    isLoading: boolean
    isFetching: boolean
    refetch?: (...args: SdkDynamic[]) => Promise<SdkDynamic>
  }
  export function useMutation(opts: Record<string, unknown>): {
    mutate?: (...args: SdkDynamic[]) => void
    mutateAsync?: (...args: SdkDynamic[]) => Promise<SdkDynamic>
  }
  export function usePortalShell(): boolean
  export function useValue(atom: SdkDynamic): SdkDynamic
  export function haptic(...args: SdkDynamic[]): void
}

declare module 'react' {
  // Reason: React is runtime-injected; hooks are intentionally loosely typed rather than
  // adding @types/react as a dependency to this single-file plugin.
  type ReactDynamic = any
  export function useState(initial?: unknown): [ReactDynamic, (value: ReactDynamic | ((prev: ReactDynamic) => ReactDynamic)) => void]
  export function useRef(initial?: unknown): { current: ReactDynamic }
  export function useEffect(effect: () => void | (() => void), deps?: unknown[]): void
  export function useLayoutEffect(effect: () => void | (() => void), deps?: unknown[]): void
  export function useMemo<T = ReactDynamic>(factory: () => T, deps?: unknown[]): T
  export function useCallback<T = ReactDynamic>(callback: T, deps?: unknown[]): T
  export function useSyncExternalStore<T = ReactDynamic>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => T,
    getServerSnapshot?: () => T
  ): T
}

declare module 'react/jsx-runtime' {
  export function jsx(type: unknown, props: Record<string, unknown> | null, key?: unknown): unknown
  export function jsxs(type: unknown, props: Record<string, unknown> | null, key?: unknown): unknown
}
