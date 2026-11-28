/**
 * The icons a figure's `<icon name="…"/>` can draw: plain strokes on a 24-unit
 * grid, drawn for MDraft. Unknown names draw nothing; an icon is decoration and
 * never carries a figure's meaning on its own.
 */

const ARROW_DOWN = ["M12 5v14", "M6 13l6 6 6-6"];
const ARROW_UP = ["M12 19V5", "M6 11l6-6 6 6"];
const ARROW_RIGHT = ["M5 12h14", "M13 6l6 6-6 6"];
const ARROW_LEFT = ["M19 12H5", "M11 6l-6 6 6 6"];
const CHECK = ["M5 12.5l4.5 4.5L19 7.5"];
const CLOSE = ["M6 6l12 12", "M18 6L6 18"];
const INFO = ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z", "M12 11v5", "M12 8h.01"];
const WARNING = ["M12 4L2.5 20h19L12 4z", "M12 10v4", "M12 17h.01"];
const ARROW_DOWN_UP = ["M8 4v16", "M4 16l4 4 4-4", "M16 20V4", "M12 8l4-4 4 4"];

export const ICONS: Record<string, readonly string[]> = {
  "arrow-down": ARROW_DOWN,
  "arrow-up": ARROW_UP,
  "arrow-right": ARROW_RIGHT,
  "arrow-left": ARROW_LEFT,
  "chevron-down": ["M6 9l6 6 6-6"],
  "chevron-up": ["M6 15l6-6 6 6"],
  "chevron-right": ["M9 6l6 6-6 6"],
  "chevron-left": ["M15 6l-6 6 6 6"],
  check: CHECK,
  "check-circle": ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z", "M8 12.5l3 3 5-6"],
  x: CLOSE,
  close: CLOSE,
  plus: ["M12 5v14", "M5 12h14"],
  minus: ["M5 12h14"],
  info: INFO,
  "info-circle": INFO,
  warning: WARNING,
  "alert-triangle": WARNING,
  alert: WARNING,
  circle: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z"],
  dot: ["M12 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2z"],
  "arrow-down-right": ["M7 7l10 10", "M17 9v8H9"],
  "arrow-up-right": ["M7 17L17 7", "M9 7h8v8"],
  "arrow-down-up": ARROW_DOWN_UP,
  "arrow-up-down": ARROW_DOWN_UP,
  "arrow-left-right": ["M3 8h16", "M15 4l4 4-4 4", "M21 16H5", "M9 12l-4 4 4 4"],
  cpu: [
    "M7 6h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1z",
    "M10 10h4v4h-4z",
    "M10 2v4",
    "M14 2v4",
    "M10 18v4",
    "M14 18v4",
    "M2 10h4",
    "M2 14h4",
    "M18 10h4",
    "M18 14h4",
  ],
  "hard-drive": [
    "M3 13l3-8h12l3 8",
    "M3 13h18v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z",
    "M7 16h.01",
    "M11 16h.01",
  ],
  server: ["M4 4h16v6H4z", "M4 14h16v6H4z", "M8 7h.01", "M8 17h.01"],
  database: [
    "M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z",
    "M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6",
    "M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3",
  ],
  cloud: ["M7 18h10a4 4 0 0 0 .5-8A6 6 0 0 0 6 9.5 4.3 4.3 0 0 0 7 18z"],
  zap: ["M13 2L4 14h7l-1 8 9-12h-7z"],
  clock: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z", "M12 7v5l3 3"],
  lock: ["M5 11h14v10H5z", "M8 11V7a4 4 0 0 1 8 0v4"],
  globe: [
    "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z",
    "M3 12h18",
    "M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9c-2.5-2.5-3.5-5.5-3.5-9s1-6.5 3.5-9z",
  ],
  file: ["M6 3h8l4 4v14H6z", "M14 3v4h4"],
  folder: ["M3 6h6l2 2h10v11H3z"],
  user: ["M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8z", "M4 21c0-4 3.6-6 8-6s8 2 8 6"],
  search: ["M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13z", "M15.5 15.5L20 20"],
  star: ["M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z"],
};
