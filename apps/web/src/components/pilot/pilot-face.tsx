import { type PilotFace as Face, DEFAULT_PILOT_FACE, isPilotFace } from "@autopr/shared/pilot";
import { cn } from "@autopr/ui/lib/utils";
import { type ReactNode, useId } from "react";

import { MASCOT_BODY_PATH, MASCOT_PAW_PATH } from "#/lib/mascot-paths";

const INK = "#121826";

type Mouth = "smile" | "grin" | "o" | "smirk" | "calm";

type FaceArt = {
  label: string;
  body: readonly [string, string];
  tile: string;
  lightTile: boolean;
  mouth: Mouth;
  look: readonly [number, number];
  antenna?: boolean;
  hideEyes?: boolean;
  accessory: ReactNode;
};

const MOUTHS: Record<Mouth, ReactNode> = {
  smile: <path d="M466 646C486 674 528 674 548 642" stroke={INK} strokeWidth={13} strokeLinecap="round" fill="none" />,
  grin: (
    <>
      <path d="M452 634C470 690 540 690 556 630Z" fill={INK} stroke={INK} strokeWidth={8} strokeLinejoin="round" />
      <path d="M478 664C492 676 518 676 532 662" stroke="#ff7a8a" strokeWidth={12} strokeLinecap="round" fill="none" />
    </>
  ),
  o: <ellipse cx={506} cy={654} rx={18} ry={22} fill={INK} />,
  smirk: <path d="M470 654C502 670 532 660 554 634" stroke={INK} strokeWidth={13} strokeLinecap="round" fill="none" />,
  calm: <path d="M474 652C494 662 520 662 540 652" stroke={INK} strokeWidth={13} strokeLinecap="round" fill="none" />,
};

export const PILOT_FACE_ART: Record<Face, FaceArt> = {
  aviator: {
    label: "Aviator",
    body: ["#a27bff", "#6a3fe9"],
    tile: "#f4c2a1",
    lightTile: true,
    mouth: "smile",
    look: [10, -6],
    accessory: (
      <>
        <path d="M296 404C296 238 392 182 500 182S704 238 704 404Z" fill="#8a5632" />
        <path d="M330 300C370 236 430 210 500 208" stroke="#a8714a" strokeWidth={18} strokeLinecap="round" fill="none" />
        <ellipse cx={292} cy={440} rx={36} ry={62} fill="#734426" />
        <ellipse cx={708} cy={440} rx={36} ry={62} fill="#734426" />
        <path d="M300 372C380 336 620 336 700 372" stroke="#3a2414" strokeWidth={40} fill="none" />
        <g fill="#c9f0ff" stroke="#f0b13c" strokeWidth={18}>
          <circle cx={432} cy={350} r={58} />
          <circle cx={568} cy={350} r={58} />
        </g>
        <path d="M408 334l22-20M544 334l22-20" stroke="#fff" strokeWidth={12} strokeLinecap="round" />
      </>
    ),
  },
  builder: {
    label: "Builder",
    body: ["#4fd1bd", "#16907f"],
    tile: "#2d3b5e",
    lightTile: false,
    mouth: "grin",
    look: [-8, 4],
    accessory: (
      <>
        <path d="M318 338C322 226 404 168 500 168S678 226 682 338Z" fill="#ffd02e" />
        <path d="M448 176C448 150 552 150 552 176L560 338H440Z" fill="#ffe27a" />
        <path d="M270 336H730" stroke="#f2b400" strokeWidth={40} strokeLinecap="round" />
      </>
    ),
  },
  cool: {
    label: "Cool",
    body: ["#ff9572", "#e5512f"],
    tile: "#8fd4e8",
    lightTile: true,
    mouth: "smirk",
    look: [0, 0],
    antenna: true,
    hideEyes: true,
    accessory: (
      <g transform="translate(0 150) rotate(-3 500 360)">
        <path d="M318 330H682" stroke={INK} strokeWidth={22} strokeLinecap="round" />
        <path d="M336 326H488C488 424 458 448 414 448S336 424 336 326ZM512 326H664C664 424 634 448 590 448S512 424 512 326Z" fill={INK} />
        <path d="M364 350 410 350M540 350 586 350" stroke="#8fd8ff" strokeWidth={13} strokeLinecap="round" />
      </g>
    ),
  },
  scholar: {
    label: "Scholar",
    body: ["#74b9ff", "#3577e6"],
    tile: "#f3e1a6",
    lightTile: true,
    mouth: "calm",
    look: [6, 10],
    antenna: true,
    accessory: (
      <>
        <g fill="#ffffff1f" stroke={INK} strokeWidth={16}>
          <circle cx={408} cy={505} r={100} />
          <circle cx={600} cy={505} r={100} />
        </g>
        <path d="M490 498C496 488 512 488 518 498M308 492 270 474M700 492 738 474" stroke={INK} strokeWidth={16} strokeLinecap="round" fill="none" />
      </>
    ),
  },
  "on-call": {
    label: "On call",
    body: ["#8fe07a", "#3aa63a"],
    tile: "#3a2a58",
    lightTile: false,
    mouth: "o",
    look: [-12, -4],
    accessory: (
      <>
        <path d="M262 446C256 172 744 172 738 446" stroke="#1f2433" strokeWidth={28} fill="none" strokeLinecap="round" />
        <rect x={228} y={414} width={68} height={124} rx={30} fill="#1f2433" />
        <rect x={704} y={414} width={68} height={124} rx={30} fill="#1f2433" />
        <rect x={244} y={438} width={20} height={76} rx={10} fill="#ff6b6b" />
        <rect x={736} y={438} width={20} height={76} rx={10} fill="#ff6b6b" />
        <path d="M262 530C268 618 338 662 420 656" stroke="#1f2433" strokeWidth={16} fill="none" strokeLinecap="round" />
        <rect x={410} y={636} width={44} height={38} rx={19} fill="#1f2433" />
      </>
    ),
  },
  cozy: {
    label: "Cozy",
    body: ["#ff98c6", "#e2508f"],
    tile: "#cdeedd",
    lightTile: true,
    mouth: "smile",
    look: [14, 6],
    accessory: (
      <>
        <path d="M296 372C296 228 390 176 500 176S704 228 704 372Z" fill="#2f6f8f" />
        <path d="M360 260C400 214 450 200 500 198" stroke="#4b92b4" strokeWidth={18} strokeLinecap="round" fill="none" />
        <rect x={278} y={328} width={444} height={70} rx={35} fill="#24566f" />
        <path d="M330 340V386M376 340V386M422 340V386M468 340V386M514 340V386M560 340V386M606 340V386M652 340V386" stroke="#1b4559" strokeWidth={10} strokeLinecap="round" />
        <circle cx={500} cy={166} r={44} fill="#f4f1e8" />
        <circle cx={486} cy={152} r={12} fill="#fff" />
      </>
    ),
  },
  royal: {
    label: "Royal",
    body: ["#8b86ff", "#4a43dc"],
    tile: "#f6d3de",
    lightTile: true,
    mouth: "smirk",
    look: [-6, -8],
    accessory: (
      <g transform="rotate(-9 500 200)">
        <path d="M404 240 384 128 450 180 500 104 550 180 616 128 596 240Z" fill="#ffcf3a" stroke="#e8a400" strokeWidth={10} strokeLinejoin="round" />
        <path d="M404 240H596" stroke="#e8a400" strokeWidth={14} strokeLinecap="round" />
        <circle cx={500} cy={204} r={15} fill="#ff5a7a" />
        <circle cx={446} cy={214} r={10} fill="#5ac8ff" />
        <circle cx={554} cy={214} r={10} fill="#5ac8ff" />
      </g>
    ),
  },
  explorer: {
    label: "Explorer",
    body: ["#ffc463", "#ec8a1c"],
    tile: "#1e5753",
    lightTile: false,
    mouth: "grin",
    look: [10, 2],
    accessory: (
      <>
        <ellipse cx={500} cy={326} rx={236} ry={40} fill="#c39a5c" />
        <path d="M352 322C356 214 420 182 500 182S644 214 648 322Z" fill="#dcb87a" />
        <path d="M352 288H648V320H352Z" fill="#6b4a2a" />
        <path d="M396 236C420 206 456 194 500 194" stroke="#ead0a0" strokeWidth={16} strokeLinecap="round" fill="none" />
      </>
    ),
  },
};

export function pilotFaceOf(face: string | undefined): Face {
  return isPilotFace(face) ? face : DEFAULT_PILOT_FACE;
}

function Eye({ cx, look }: { cx: number; look: readonly [number, number] }) {
  const [dx, dy] = look;
  return (
    <>
      <ellipse cx={cx} cy={505} rx={64} ry={91} fill="#fff" />
      <ellipse cx={cx + dx} cy={505 + dy} rx={42} ry={62} fill={INK} />
      <circle cx={cx + dx - 15} cy={478 + dy} r={12} fill="#fff" />
    </>
  );
}

function Mascot({ face, full }: { face: Face; full: boolean }) {
  const gradientId = useId();
  const art = PILOT_FACE_ART[face];
  return (
    <svg viewBox={full ? "150 0 700 900" : "200 112 600 600"} aria-hidden="true" className="block size-full">
      <linearGradient id={gradientId} x1="0" y1="0" x2=".35" y2="1">
        <stop offset="0" stopColor={art.body[0]} />
        <stop offset="1" stopColor={art.body[1]} />
      </linearGradient>
      {art.antenna ? (
        full ? (
          <>
            <path d="M500 118V214" stroke={INK} strokeWidth={22} strokeLinecap="round" />
            <circle cx={500} cy={66} r={43} fill="none" stroke={art.body[1]} strokeWidth={25} />
          </>
        ) : (
          <>
            <path d="M500 214V170" stroke={INK} strokeWidth={20} strokeLinecap="round" />
            <circle cx={500} cy={148} r={24} fill="none" stroke={art.body[1]} strokeWidth={18} />
          </>
        )
      ) : null}
      <path d={MASCOT_BODY_PATH} fill={`url(#${gradientId})`} />
      <path d="M344 350C364 300 392 268 428 250" stroke="#fff" strokeOpacity={0.35} strokeWidth={26} strokeLinecap="round" fill="none" />
      <ellipse cx={318} cy={606} rx={36} ry={20} fill="#ff6f91" opacity={0.35} />
      <ellipse cx={692} cy={606} rx={36} ry={20} fill="#ff6f91" opacity={0.35} />
      {art.hideEyes ? null : (
        <>
          <Eye cx={408} look={art.look} />
          <Eye cx={600} look={art.look} />
        </>
      )}
      {MOUTHS[art.mouth]}
      {art.accessory}
      {full ? (
        <g fill={art.body[1]} stroke="#00000022" strokeWidth={5}>
          <path transform="translate(212 764)" d={MASCOT_PAW_PATH} />
          <path transform="translate(652 764)" d={MASCOT_PAW_PATH} />
        </g>
      ) : null}
    </svg>
  );
}

export function PilotFace({ face, className }: { face: string | undefined; className?: string }) {
  const resolved = pilotFaceOf(face);
  return (
    <span
      aria-hidden="true"
      style={{ backgroundColor: PILOT_FACE_ART[resolved].tile }}
      className={cn("inline-flex size-5 shrink-0 overflow-hidden rounded-[6px]", className)}
    >
      <Mascot face={resolved} full={false} />
    </span>
  );
}

export function PilotMascot({ face, className }: { face: Face; className?: string }) {
  return (
    <span aria-hidden="true" className={cn("block", className)}>
      <Mascot face={face} full />
    </span>
  );
}
