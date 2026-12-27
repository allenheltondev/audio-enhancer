// Small inline icons; they take the current text color.
type Props = { size?: number };
const svg = (size: number) => ({
  width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
  strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true,
});

export const PlayIcon = ({ size = 20 }: Props) => (
  <svg {...svg(size)} fill="currentColor" stroke="none"><path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5Z" /></svg>
);
export const PauseIcon = ({ size = 20 }: Props) => (
  <svg {...svg(size)} fill="currentColor" stroke="none"><rect x="5.5" y="4" width="4.5" height="16" rx="1.2" /><rect x="14" y="4" width="4.5" height="16" rx="1.2" /></svg>
);
export const UploadIcon = ({ size = 22 }: Props) => (
  <svg {...svg(size)}><path d="M12 15V4M7.5 8.5 12 4l4.5 4.5M5 15v3.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V15" /></svg>
);
export const WaveIcon = ({ size = 18 }: Props) => (
  <svg {...svg(size)}><path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2" /></svg>
);
export const SparkleIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><path d="M12 3.5 13.8 9a1 1 0 0 0 .7.7L20 11.5l-5.5 1.8a1 1 0 0 0-.7.7L12 19.5 10.2 14a1 1 0 0 0-.7-.7L4 11.5l5.5-1.8a1 1 0 0 0 .7-.7Z" /></svg>
);
export const TextIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><path d="M4 6h16M4 11h16M4 16h10" /></svg>
);
export const CheckIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>
);
export const AlertIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><circle cx="12" cy="12" r="9" /><path d="M12 7.5v5.5M12 16.5v.01" /></svg>
);
export const BackIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><path d="M15 5l-7 7 7 7" /></svg>
);
export const UndoIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><path d="M9 14 4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" /></svg>
);
export const RedoIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><path d="m15 14 5-5-5-5" /><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" /></svg>
);
export const ScissorsIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><circle cx="6" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><path d="M20 4 8.1 15.9M14.5 14.5 20 20M8.1 8.1 12 12" /></svg>
);
export const RestoreIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><path d="M3 12a9 9 0 1 0 2.6-6.4L3 8" /><path d="M3 3v5h5" /></svg>
);
export const DownloadIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19h14" /></svg>
);
export const PenIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><path d="M4 20h4L19 9a2.1 2.1 0 0 0-4-4L4 16v4Z" /><path d="m13.5 6.5 4 4" /></svg>
);
export const LinkIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1" /></svg>
);
export const CloseIcon = ({ size = 18 }: Props) => (
  <svg {...svg(size)}><path d="M6 6l12 12M18 6 6 18" /></svg>
);
export const ZoomInIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5M8 11h6M11 8v6" /></svg>
);
export const ZoomOutIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5M8 11h6" /></svg>
);
export const FitIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><path d="M4 12h16M7 9l-3 3 3 3M17 9l3 3-3 3M4 5v14M20 5v14" /></svg>
);
export const ScanIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16M8 11v2M12 8v8M16 11v2" /></svg>
);
export const MicIcon = ({ size = 18 }: Props) => (
  <svg {...svg(size)}><rect x="9" y="2.5" width="6" height="11.5" rx="3" /><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7" /></svg>
);
export const StopIcon = ({ size = 20 }: Props) => (
  <svg {...svg(size)} fill="currentColor" stroke="none"><rect x="5" y="5" width="14" height="14" rx="2.5" /></svg>
);
export const RecordIcon = ({ size = 20 }: Props) => (
  <svg {...svg(size)} fill="currentColor" stroke="none"><circle cx="12" cy="12" r="7" /></svg>
);
