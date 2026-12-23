import { countEvent } from "./stats.mjs";

countEvent("page_view", location.pathname);
