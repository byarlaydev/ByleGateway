export function AppIcon({ name }: { name: string }) {
  const letters = Array.from(name.trim().toLowerCase());
  const tone = letters.reduce((n, letter) => (n * 31 + letter.codePointAt(0)!) % 5, 0);
  return <span aria-hidden="true" className="app-icon" data-tone={tone}>{letters[0]?.toUpperCase()}</span>;
}

export function Brand() {
  return (
    <span className="brand">
      <svg width="34" height="36" viewBox="0 0 32 34" fill="currentColor" aria-hidden="true">
        <path d="M2 2h17.5a9 9 0 0 1 6.1 15 9 9 0 0 1-6.1 15H2l6-6.5h11.5a2.7 2.7 0 0 0 0-5.4H9.2L2 28zM9 8.5V14h10.2a2.75 2.75 0 0 0 0-5.5Z" />
      </svg>
      <span>
        Byle <span>Gateway</span>
      </span>
    </span>
  );
}

// Continuous engraved lines, shared by the sign-in panel and the receipt edge.
const linework = (
  <svg
    className="weave"
    aria-hidden="true"
    viewBox="0 0 800 960"
    preserveAspectRatio="xMidYMid slice"
    fill="none"
  >
    <defs>
      <linearGradient id="thread" x1="0" y1="0" x2="0.83" y2="1">
        <stop stopColor="#ffffff" stopOpacity=".19" />
        <stop offset=".46" stopColor="#bafaff" />
        <stop offset=".79" stopColor="#a9afff" stopOpacity=".83" />
        <stop offset="1" stopColor="#bde9ff" stopOpacity=".12" />
      </linearGradient>
      <linearGradient id="silk" x1="0" y1="0" x2="1" y2=".17">
        <stop stopColor="#7d9fff" stopOpacity=".1" />
        <stop offset=".45" stopColor="#95c9ff" />
        <stop offset=".7" stopColor="#e5ffff" />
        <stop offset="1" stopColor="#829eff" stopOpacity=".42" />
      </linearGradient>
    </defs>
    <g stroke="url(#thread)" strokeWidth="1.15">
      {Array.from({ length: 118 }, (_, i) => (
        <path
          key={i}
          d={`M-90 ${182 + i * 3} C${312 - i * 1.3} ${-16 + i * 4} ${655 - i * 3} ${930 - i * 2} 918 ${443 - i * 3}`}
        />
      ))}
    </g>
    <g stroke="url(#silk)" strokeWidth="1.15">
      {Array.from({ length: 126 }, (_, i) => (
        <path
          key={i}
          d={`M-120 ${562 + i * 3} C${362 - i} ${873 + i * 1.5} ${326 + i * 1.85} ${138 + i * 1.1} 910 ${215 + i * 4}`}
        />
      ))}
    </g>
  </svg>
);
export function Weave() {
  return linework;
}
