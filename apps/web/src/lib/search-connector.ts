// Which Search Console or Bing connector a page shows. A website project can
// have several of each (one per site, e.g. example.com and example.de: their
// properties never overlap), and each connector has its own page
// (/p/SLUG/connectors/CONNECTOR_ID). The page puts its connector here, and
// every gsc/… and bing/… answer under it asks for that connector
// (`connector=ID`) and keeps it in its query key, so two connectors' pages
// never share cached answers. Without one (outside those pages) the API
// adds up every connector of the type for search numbers (meta.combined) and
// answers snapshots (sitemaps, URL inspection, crawl) for the first one.

import { createContext, useContext } from "react";

export const SearchConnectorContext = createContext<string | null>(null);

/** The connector the page shows, or null outside a Search Console or Bing page. */
export const useSearchConnector = () => useContext(SearchConnectorContext);

/** An API path for the connector: `connector=ID` added to its query. */
export function forConnector(path: string, connectorId: string | null): string {
  if (!connectorId) return path;
  return `${path}${path.includes("?") ? "&" : "?"}connector=${encodeURIComponent(connectorId)}`;
}
