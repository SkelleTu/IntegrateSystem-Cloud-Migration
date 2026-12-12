import { Shield, Cpu, Database, Wifi, Lock, Code, Terminal, Cloud, Server, HardDrive, Binary, Fingerprint, Key, Globe, Zap, CircuitBoard, Layers, Network } from "lucide-react";

const cyberIcons = [
  Shield, Cpu, Database, Wifi, Lock, Code, Terminal, Cloud,
  Server, HardDrive, Binary, Fingerprint, Key, Globe, Zap,
  CircuitBoard, Layers, Network,
];

interface FloatingIcon {
  id: number;
  Icon: typeof Shield;
  x: number;
  y: number;
  size: number;
  opacity: number;
  duration: number;
  delay: number;
  direction: 1 | -1;
}

const positions = [
  [4, 16], [12, 44], [20, 78], [31, 24], [39, 61], [48, 13], [57, 47],
  [66, 82], [76, 29], [86, 58], [94, 18], [8, 91], [27, 8], [45, 90],
  [63, 20], [72, 68], [82, 91], [91, 43], [15, 67], [35, 39], [53, 72],
  [69, 9], [88, 76], [97, 67],
] as const;

function generateIcons(): FloatingIcon[] {
  return positions.map(([x, y], i) => ({
    id: i,
    Icon: cyberIcons[i % cyberIcons.length],
    x,
    y,
    size: 17 + (i % 5) * 4,
    opacity: 0.16 + (i % 4) * 0.035,
    duration: 18 + (i % 7) * 3,
    delay: -(i % 9) * 2,
    direction: i % 2 === 0 ? 1 : -1,
  }));
}

const icons = generateIcons();

export function BackgroundIcons() {
  return (
    <div aria-hidden="true" className="aura-background fixed inset-0 overflow-hidden pointer-events-none z-[5] w-full h-full">
      <div className="aura-background-grid absolute inset-0" />

      <div className="aura-background-icons absolute inset-0">
        {icons.map(({ id, Icon, x, y, size, opacity, duration, delay, direction }) => (
          <span
            key={id}
            className="aura-floating-icon absolute"
            style={{
              left: `${x}%`,
              top: `${y}%`,
              opacity,
              animationDuration: `${duration}s`,
              animationDelay: `${delay}s`,
            }}
          >
            <Icon
              size={size}
              strokeWidth={1.15}
              style={{
                animationDuration: `${duration * 2}s`,
                animationDirection: direction === 1 ? "normal" : "reverse",
              }}
            />
          </span>
        ))}
      </div>

      <div className="aura-background-glow absolute inset-0" />
      <div className="aura-background-scanlines absolute inset-0" />
    </div>
  );
}
