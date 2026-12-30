// The parts that every screen is made of. A part takes values and callbacks only: it never calls the app
// server and it never reads the address, so it can be shown anywhere.
//
// Each part and its prop types are in the file of its kind, and every view imports them from here. The classes
// they use are in ../kit.css.
export { Icon, type IconName, type Tone } from "./icons.tsx";
export { Badge, Button, Card, Empty, Failed, Loading, Meter, Page, Progress, Query, Seg, Stat, Tabs, type ButtonProps } from "./basics.tsx";
export { Field, Switch } from "./forms.tsx";
export { DiffLists, Time, Tree, type TreeNode } from "./data.tsx";
export { Code, CommandHint } from "./code.tsx";
export { Drawer, Toasts, toast } from "./overlay.tsx";
export { Bars, Lines, Spark } from "./charts.tsx";
