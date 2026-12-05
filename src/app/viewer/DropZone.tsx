import React, { useRef, useState } from 'react';
import { en, th, useI18n } from '../i18n';

export interface DropZoneProps {
  /** Files dropped on the zone, in drop order */
  onFiles: (files: File[]) => void;
  /** `id` of the file input the "choose file" control opens */
  fileInputId: string;
}

const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes('Files');

/**
 * Phase 1H / H1b: start screen while no document is open. Dropping files here opens
 * them (App decides which one). The hint is shown in the current language with the
 * other language underneath, as the start screen did before.
 */
export const DropZone: React.FC<DropZoneProps> = ({ onFiles, fileInputId }) => {
  const { t, locale } = useI18n();
  const [isOver, setIsOver] = useState(false);
  // dragenter/dragleave also fire for child elements; count them
  const depth = useRef(0);

  const otherHint = (locale === 'th' ? en : th)['dropzone.title'];

  return (
    <main
      data-testid="drop-zone"
      aria-label={t('dropzone.label')}
      onDragEnter={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        depth.current += 1;
        setIsOver(true);
      }}
      onDragOver={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={() => {
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setIsOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        depth.current = 0;
        setIsOver(false);
        const files = Array.from(e.dataTransfer.files);
        if (files.length > 0) onFiles(files);
      }}
      style={{
        flex: 1,
        position: 'relative',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        margin: '16px',
        borderRadius: '12px',
        border: `2px dashed ${isOver ? '#1a73e8' : '#c4c7c5'}`,
        backgroundColor: isOver ? '#e8f0fe' : 'transparent',
        color: '#666',
        transition: 'background-color 120ms, border-color 120ms',
      }}
    >
      <p style={{ fontSize: '1.2rem', marginBottom: '8px' }}>
        {isOver ? t('dropzone.release') : t('dropzone.title')}
      </p>
      <p style={{ fontSize: '0.9rem', color: '#888', marginTop: 0 }}>{otherHint}</p>
      <label
        htmlFor={fileInputId}
        data-testid="drop-zone-choose"
        style={{
          marginTop: '12px',
          padding: '6px 14px',
          border: '1px solid #1a73e8',
          borderRadius: '4px',
          color: '#1a73e8',
          cursor: 'pointer',
          fontWeight: 500,
        }}
      >
        {t('dropzone.choose')}
      </label>
    </main>
  );
};
