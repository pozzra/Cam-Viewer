import React, { useMemo, useRef, useState } from 'react';
import {
  LayoutChangeEvent,
  PanResponder,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { MediaStream, RTCView } from 'react-native-webrtc';
import type { DisplayDescriptor, IcePathType } from '../types/protocol';
import { normalizeTouchPoint } from '../webrtc/inputHelpers';

interface RemoteControlScreenProps {
  remoteStream: MediaStream | null;
  icePath: IcePathType;
  displays: DisplayDescriptor[];
  activeDisplay: number;
  onSelectDisplay: (displayIndex: number) => void;
  onSendRealtimeInput: (event: Record<string, unknown>) => void;
  onSendRpcCommand: (action: string, params?: Record<string, unknown>) => void;
}

/**
 * Live remote desktop viewer (`RTCView`) with normalized touch-to-pointer trackpad
 * gestures (tap, two-finger tap right-click, drag, two-finger scroll), keyboard
 * input, monitor switching, and presentation/media remote controls.
 */
export const RemoteControlScreen: React.FC<RemoteControlScreenProps> = ({
  remoteStream,
  icePath,
  displays,
  activeDisplay,
  onSelectDisplay,
  onSendRealtimeInput,
  onSendRpcCommand,
}) => {
  const [surfaceSize, setSurfaceSize] = useState({ width: 1, height: 1 });
  const [textDraft, setTextDraft] = useState('');
  const gestureStartRef = useRef<{ time: number; x: number; y: number; touches: number }>({
    time: 0,
    x: 0,
    y: 0,
    touches: 0,
  });
  const lastMoveRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const draggingRef = useRef(false);

  /**
   * Captures the rendered touch surface dimensions for `[0.0, 1.0]` coordinate scaling.
   */
  const handleLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setSurfaceSize({ width: Math.max(width, 1), height: Math.max(height, 1) });
  };

  /**
   * Maps single-finger taps/drags and two-finger taps/scrolls onto `input-realtime` events.
   */
  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderGrant: (evt) => {
          const touches = evt.nativeEvent.touches.length;
          const { locationX, locationY } = evt.nativeEvent;
          gestureStartRef.current = {
            time: Date.now(),
            x: locationX,
            y: locationY,
            touches,
          };
          lastMoveRef.current = { x: locationX, y: locationY };
          draggingRef.current = false;
        },
        onPanResponderMove: (evt) => {
          const touches = evt.nativeEvent.touches.length;
          const { locationX, locationY } = evt.nativeEvent;
          const dx = locationX - lastMoveRef.current.x;
          const dy = locationY - lastMoveRef.current.y;
          lastMoveRef.current = { x: locationX, y: locationY };

          // Two-finger vertical/horizontal pan emits smooth wheel scroll deltas.
          if (touches >= 2) {
            onSendRealtimeInput({
              kind: 'scroll',
              dx: Number((dx * 0.1).toFixed(2)),
              dy: Number((-dy * 0.1).toFixed(2)),
            });
            return;
          }

          const norm = normalizeTouchPoint(
            locationX,
            locationY,
            surfaceSize.width,
            surfaceSize.height
          );
          const dist = Math.hypot(
            locationX - gestureStartRef.current.x,
            locationY - gestureStartRef.current.y
          );
          if (!draggingRef.current && dist > 10) {
            draggingRef.current = true;
            onSendRealtimeInput({ kind: 'mouse_down', x: norm.x, y: norm.y, button: 'left' });
          } else {
            onSendRealtimeInput({ kind: 'move', x: norm.x, y: norm.y });
          }
        },
        onPanResponderRelease: (evt) => {
          const { locationX, locationY } = evt.nativeEvent;
          const norm = normalizeTouchPoint(
            locationX,
            locationY,
            surfaceSize.width,
            surfaceSize.height
          );
          const duration = Date.now() - gestureStartRef.current.time;
          const dist = Math.hypot(
            locationX - gestureStartRef.current.x,
            locationY - gestureStartRef.current.y
          );

          if (draggingRef.current) {
            onSendRealtimeInput({ kind: 'mouse_up', x: norm.x, y: norm.y, button: 'left' });
            draggingRef.current = false;
            return;
          }

          // Quick two-finger tap -> right-click; quick single tap -> left-click.
          if (duration < 300 && dist < 12) {
            if (gestureStartRef.current.touches >= 2) {
              onSendRealtimeInput({ kind: 'right_click', x: norm.x, y: norm.y });
            } else {
              onSendRealtimeInput({ kind: 'tap', x: norm.x, y: norm.y });
            }
          }
        },
      }),
    [onSendRealtimeInput, surfaceSize.height, surfaceSize.width]
  );

  /**
   * Sends typed text characters to the remote desktop keyboard controller.
   */
  const handleSendText = () => {
    if (!textDraft) {
      return;
    }
    onSendRealtimeInput({ kind: 'text', text: textDraft });
    setTextDraft('');
  };

  return (
    <View style={styles.container}>
      {/* Top Bar: ICE path badge + monitor selector */}
      <View style={styles.topBar}>
        <Text style={styles.iceBadge}>ICE: {icePath}</Text>
        <View style={styles.displayRow}>
          {displays.map((d) => (
            <TouchableOpacity
              key={d.index}
              style={[
                styles.displayChip,
                d.index === activeDisplay && styles.displayChipActive,
              ]}
              onPress={() => onSelectDisplay(d.index)}
            >
              <Text style={styles.chipText}>Display {d.index}</Text>
            </TouchableOpacity>
          ))}
        </View>
      </View>

      {/* Remote Screen + Touch-to-Pointer Surface */}
      <View style={styles.viewerBox} onLayout={handleLayout} {...panResponder.panHandlers}>
        {remoteStream ? (
          <RTCView
            streamURL={remoteStream.toURL()}
            style={styles.rtcView}
            objectFit="contain"
          />
        ) : (
          <View style={styles.placeholder}>
            <Text style={styles.placeholderTitle}>Touchpad / Screen Surface</Text>
            <Text style={styles.placeholderSub}>
              Tap = Left Click • 2-Finger Tap = Right Click • Drag = Move/Select • 2-Finger Drag = Scroll
            </Text>
          </View>
        )}
      </View>

      {/* Text / Key Input Row */}
      <View style={styles.inputRow}>
        <TextInput
          style={styles.input}
          value={textDraft}
          onChangeText={setTextDraft}
          placeholder="Type text to send to desktop..."
          placeholderTextColor="#94a3b8"
        />
        <TouchableOpacity style={styles.btnPrimary} onPress={handleSendText}>
          <Text style={styles.btnText}>Type</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.btnSecondary}
          onPress={() => onSendRealtimeInput({ kind: 'key_tap', key: 'enter' })}
        >
          <Text style={styles.btnText}>Enter</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.btnSecondary}
          onPress={() => onSendRealtimeInput({ kind: 'key_tap', key: 'backspace' })}
        >
          <Text style={styles.btnText}>Bksp</Text>
        </TouchableOpacity>
      </View>

      {/* Media & Presentation Remote RPC Deck */}
      <View style={styles.rpcDeck}>
        <TouchableOpacity
          style={styles.rpcBtn}
          onPress={() => onSendRpcCommand('media_play_pause')}
        >
          <Text style={styles.btnText}>Play/Pause</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.rpcBtn}
          onPress={() => onSendRpcCommand('volume_down')}
        >
          <Text style={styles.btnText}>Vol -</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.rpcBtn}
          onPress={() => onSendRpcCommand('volume_up')}
        >
          <Text style={styles.btnText}>Vol +</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.rpcBtn}
          onPress={() => onSendRpcCommand('slide_prev')}
        >
          <Text style={styles.btnText}>Slide Prev</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.rpcBtn}
          onPress={() => onSendRpcCommand('slide_next')}
        >
          <Text style={styles.btnText}>Slide Next</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a', padding: 10, gap: 8 },
  topBar: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  iceBadge: {
    backgroundColor: '#1e3a8a',
    color: '#f8fafc',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
    fontSize: 12,
    fontWeight: '700',
  },
  displayRow: { flexDirection: 'row', gap: 6 },
  displayChip: { backgroundColor: '#334155', paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6 },
  displayChipActive: { backgroundColor: '#0284c7' },
  chipText: { color: '#f8fafc', fontSize: 12, fontWeight: '600' },
  viewerBox: {
    flex: 1,
    backgroundColor: '#020617',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#334155',
    overflow: 'hidden',
    justifyContent: 'center',
    alignItems: 'center',
  },
  rtcView: { width: '100%', height: '100%' },
  placeholder: { padding: 20, alignItems: 'center', gap: 6 },
  placeholderTitle: { color: '#e2e8f0', fontSize: 16, fontWeight: '700' },
  placeholderSub: { color: '#94a3b8', fontSize: 12, textAlign: 'center' },
  inputRow: { flexDirection: 'row', gap: 6, alignItems: 'center' },
  input: {
    flex: 1,
    backgroundColor: '#1e293b',
    color: '#f8fafc',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderWidth: 1,
    borderColor: '#334155',
  },
  btnPrimary: { backgroundColor: '#0284c7', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 9 },
  btnSecondary: { backgroundColor: '#475569', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 9 },
  rpcDeck: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, justifyContent: 'space-between' },
  rpcBtn: { backgroundColor: '#334155', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8 },
  btnText: { color: '#ffffff', fontSize: 12, fontWeight: '600' },
});
