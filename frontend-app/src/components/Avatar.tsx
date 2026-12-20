import React from "react";

interface AvatarProps {
  name: string;
  src?: string;
  size?: number;
  round?: boolean;
  accentColor?: string;
  online?: "online" | "warm" | "off";
  onClick?: () => void;
  title?: string;
}

export const Avatar: React.FC<AvatarProps> = ({
  name,
  src,
  size = 36,
  round = false,
  accentColor,
  online,
  onClick,
  title,
}) => {
  const style: React.CSSProperties = {
    width: size,
    height: size,
    fontSize: Math.max(11, Math.round(size * 0.37)),
    cursor: onClick ? "pointer" : undefined,
    ...(accentColor && !src
      ? { color: accentColor, borderColor: `${accentColor}44`, background: `${accentColor}20` }
      : {}),
  };

  return (
    <div
      className={`avatar${round ? " round" : ""}`}
      style={style}
      onClick={onClick}
      title={title}
    >
      {src ? <img src={src} alt={name} /> : <span>{(name || "?").slice(-1)}</span>}
      {online && online !== "off" && <span className={`avatar-dot ${online}`} />}
    </div>
  );
};
