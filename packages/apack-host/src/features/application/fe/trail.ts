// The breadcrumbs and context menu of the surface open: derived purely from its `@apackdev/state` snapshot and
// `chrome` table (consumed reactively by the renderer's `useSurfaceTrail` composable).
import type { BreadcrumbItem, ContextMenuItem, SurfaceChrome } from '@apackdev/sdk/fe';
import { splitRef } from '@apackdev/sdk/ids';
import { computeTrail } from './chrome.ts';

const capitalizeFirstLetter = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export type { BreadcrumbItem };

export type UpdateData = {
  crumbs: BreadcrumbItem[];
  target?: string;
  menuItems: ContextMenuItem[];
};

export interface TrailSurfaceState {
  readonly id: string;
  readonly at?: string;
  readonly data: unknown;
  readonly chrome?: SurfaceChrome<never>;
}

export function computeCrumbs(surface: TrailSurfaceState): UpdateData {
  const at = surface.at && surface.at !== '' ? surface.at : undefined;
  const computed = computeTrail(surface.chrome as SurfaceChrome | undefined, { ...(at !== undefined ? { at } : {}), data: surface.data });
  const fallbackLabel = capitalizeFirstLetter(splitRef(surface.id)?.featureId ?? surface.id);
  const crumbs = computed.breadcrumbs.length > 0
    ? [...computed.breadcrumbs]
    : (fallbackLabel ? [{ label: fallbackLabel, target: computed.target ?? '' }] : []);
  const target = computed.target ?? crumbs[crumbs.length - 1]?.target;
  return { crumbs, target, menuItems: [...computed.contextMenu] };
}
