import { designTokensCss } from "../shared/designTokens.ts";
import { STATION_KIT_STYLE } from "./stationPageStyle/kit.ts";
import { STATION_VIEWS_STYLE } from "./stationPageStyle/views.ts";

/**
 * How the station's page looks: the one stylesheet of `stationPage.ts`, carried in the page
 * itself. Nothing is fetched from anywhere. It starts with the design tokens every window
 * and app shares; colours, sizes and moods come from there and from nowhere else.
 *
 * Hierarchy comes from space, size and tone. A card has a surface and no border, and holds
 * no other card. There is one `.btn-main` in a view.
 */
export const STATION_STYLE = designTokensCss("phone") + STATION_KIT_STYLE + STATION_VIEWS_STYLE;
