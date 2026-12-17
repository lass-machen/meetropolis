import React from 'react';
import type { WorldRoom } from '../types/colyseus';
import type { AVManager } from '../av/avManager';
import type { GameBridge, PlayerDirection } from '../types/game';
import type { ZoneManager } from '../game/zoneManager';
import type { EditorState } from '../services/EditorService';

export type AnyRef<T> = React.MutableRefObject<T>;

export interface UseWorldRoomArgs {
  apiBase: string;
  me: { id: string; email: string; name?: string } | null;
  avRef: AnyRef<AVManager | null>;
  colyseusRef: AnyRef<WorldRoom | null>;
  localPosRef: AnyRef<{ id: string; x?: number; y?: number }>;
  remotesRef: AnyRef<Record<string, { x: number; y: number; dnd?: boolean; avatarId?: string }>>;
  colyseusToLivekitMap: AnyRef<Record<string, string>>;
  identityToNameMap: AnyRef<Record<string, string>>;
  gameBridge: GameBridge;
  // editor/zone sync
  editor: EditorState;
  setEditor: React.Dispatch<React.SetStateAction<EditorState>>;
  zoneRef: AnyRef<ZoneManager | null>;
  // UI & audio
  buildParticipantList: () => void;
  applyVolumesToUi: () => void;
  setBubbleUi: React.Dispatch<React.SetStateAction<{ active: boolean; members: string[] }>>;
  // bubble members (used by VolumeManager providers)
  bubbleMembersRef: AnyRef<Set<string>>;
  // bubble groups mapping: colyseusId -> groupId
  bubbleGroupsRef: AnyRef<Record<string, string>>;
  dndRef: AnyRef<boolean>;
  setAvState: React.Dispatch<React.SetStateAction<{ mic: boolean; cam: boolean; share: boolean; dnd: boolean }>>;
  // roster
  rosterByIdentityRef: AnyRef<Record<string, { name: string; x: number; y: number }>>;
  setRoster: React.Dispatch<
    React.SetStateAction<
      Array<{ identity: string; name: string; online: boolean; x?: number; y?: number; lastSeen?: string }>
    >
  >;
  // lifetime
  disposedRef: AnyRef<boolean>;
  // connection monitor (optional)
  setConnectionStatus?: React.Dispatch<
    React.SetStateAction<{ reconnecting: boolean; lastCode?: number; lastReason?: string }>
  >;
  // AV follows the world: a terminal error suspends it before its overlay,
  // the next accepted join resumes it (see useAVManager's useAvSuspension).
  suspendAv?: () => void;
  resumeAv?: () => void;
}

export interface PlayerData {
  id: string;
  x: number;
  y: number;
  direction: PlayerDirection;
  name?: string;
  dnd?: boolean;
  identity?: string;
}

export interface ConnectionRefs {
  reconnectAttemptsRef: React.MutableRefObject<number>;
  reconnectTimerRef: React.MutableRefObject<ReturnType<typeof setTimeout> | null>;
  lastCloseInfoRef: React.MutableRefObject<{ code?: number; reason?: string }>;
  connectingRef: React.MutableRefObject<boolean>;
  coolDownUntilRef: React.MutableRefObject<number>;
  /**
   * Tracks whether the client has received the server's full_state message after a fresh connect.
   * Reset to false on handleLeave (before reconnect) and set to true when full_state arrives.
   * Consumers can use this to avoid flashing an empty roster during the reconnect gap.
   */
  hasReceivedFullStateRef: React.MutableRefObject<boolean>;
  /**
   * True while a terminal error overlay (consent, guest expiry, session takeover,
   * limits, ...) owns the connection. handleLeave must not schedule reconnects
   * then; the flag clears on the overlay's own reconnect callback or once a
   * connect succeeds.
   */
  terminalOverlayRef: React.MutableRefObject<boolean>;
  /**
   * Generation of the connect attempt that owns the connection. Every attempt
   * takes the next number; an effect cleanup or a terminal overlay advances it
   * as well. An attempt whose number is no longer current when its join settles
   * is abandoned: it leaves its room and touches no shared ref.
   */
  connectAttemptRef: React.MutableRefObject<number>;
}

export interface SchedulerRefs {
  buildListTimer: ReturnType<typeof setTimeout> | null;
  buildListRaf: number | null;
  rosterTimer: ReturnType<typeof setTimeout> | null;
  rosterRaf: number | null;
}
