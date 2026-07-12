import type { CSSProperties } from 'react';

const WINDOW_PANES = 6;
const CUBICLE_DIVIDERS = 5;

const shellStyle: CSSProperties = {
  position: 'absolute',
  zIndex: 0,
  inset: 0,
  overflow: 'hidden',
  pointerEvents: 'none',
  background: 'var(--canvas-bg)',
};

const windowsStyle: CSSProperties = {
  position: 'absolute',
  top: 62,
  right: '5%',
  left: '5%',
  display: 'grid',
  gridTemplateColumns: 'repeat(6, minmax(0, 1fr))',
  gap: 'clamp(6px, 1vw, 12px)',
  height: '15%',
  minHeight: 64,
  maxHeight: 108,
};

const windowStyle: CSSProperties = {
  position: 'relative',
  border: '1px solid var(--border-strong)',
  background: 'var(--primary-soft)',
  opacity: 0.62,
};

const mullionVerticalStyle: CSSProperties = {
  position: 'absolute',
  top: 0,
  bottom: 0,
  left: '50%',
  width: 1,
  background: 'var(--border-strong)',
};

const mullionHorizontalStyle: CSSProperties = {
  position: 'absolute',
  top: '48%',
  right: 0,
  left: 0,
  height: 1,
  background: 'var(--border-strong)',
};

const workFloorStyle: CSSProperties = {
  position: 'absolute',
  top: '27%',
  right: 0,
  bottom: '24%',
  left: 0,
  borderBlock: '1px solid var(--border)',
  background: 'var(--surface-2)',
  opacity: 0.7,
};

const meetingZoneStyle: CSSProperties = {
  position: 'absolute',
  right: '5%',
  bottom: '2.5%',
  width: 'min(190px, 42%)',
  height: 84,
  borderTop: '1px solid var(--border)',
  background: 'var(--c-gray-soft)',
  opacity: 0.6,
};

const meetingTableStyle: CSSProperties = {
  position: 'absolute',
  top: 21,
  left: '19%',
  width: '62%',
  height: 44,
  border: '2px solid var(--office-desk-edge)',
  borderRadius: 6,
  background: 'var(--office-desk)',
};

const meetingChairStyle: CSSProperties = {
  position: 'absolute',
  width: 24,
  height: 12,
  border: '1px solid var(--office-monitor)',
  borderRadius: 4,
  background: 'var(--office-chair)',
};

/**
 * A viewport-level office shell. It is intentionally presentation-only: workflow facts remain
 * React Flow nodes, while the room gives those workstations a continuous physical context.
 */
export default function OfficeBackdrop() {
  return (
    <div className="office-backdrop" style={shellStyle} aria-hidden="true">
      <div className="office-backdrop__windows" style={windowsStyle}>
        {Array.from({ length: WINDOW_PANES }, (_, index) => (
          <span className="office-backdrop__window" style={windowStyle} key={index}>
            <span style={mullionVerticalStyle} />
            <span style={mullionHorizontalStyle} />
          </span>
        ))}
      </div>
      <span
        className="office-backdrop__wall-rail"
        style={{
          position: 'absolute', top: '26%', right: 0, left: 0, height: 8,
          borderBlock: '1px solid var(--border)', background: 'var(--surface-2)', opacity: 0.72,
        }}
      />
      <div className="office-backdrop__work-floor" style={workFloorStyle}>
        {Array.from({ length: CUBICLE_DIVIDERS }, (_, index) => (
          <span
            className="office-backdrop__divider"
            style={{
              position: 'absolute', top: '8%', bottom: '10%', width: 1,
              left: `${((index + 1) / (CUBICLE_DIVIDERS + 1)) * 100}%`,
              background: 'var(--border-strong)', opacity: 0.46,
            }}
            key={index}
          >
            <span style={{ position: 'absolute', top: 0, left: -34, width: 68, height: 7, border: '1px solid var(--border-strong)', borderBottom: 0 }} />
          </span>
        ))}
      </div>
      <div className="office-backdrop__meeting-zone" style={meetingZoneStyle}>
        <span className="office-backdrop__meeting-table" style={meetingTableStyle} />
        <span className="office-backdrop__meeting-chair office-backdrop__meeting-chair--top" style={{ ...meetingChairStyle, top: 5, left: '44%' }} />
        <span className="office-backdrop__meeting-chair office-backdrop__meeting-chair--right" style={{ ...meetingChairStyle, top: 37, right: 7, transform: 'rotate(90deg)' }} />
        <span className="office-backdrop__meeting-chair office-backdrop__meeting-chair--bottom" style={{ ...meetingChairStyle, bottom: 3, left: '44%' }} />
        <span className="office-backdrop__meeting-chair office-backdrop__meeting-chair--left" style={{ ...meetingChairStyle, top: 37, left: 7, transform: 'rotate(90deg)' }} />
      </div>
    </div>
  );
}
