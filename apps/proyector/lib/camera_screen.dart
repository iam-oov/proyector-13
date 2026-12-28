import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'camera.dart';
import 'state.dart';

/// Vista a pantalla completa de la cámara IP RTSP.
///
/// Muestra el reproductor nativo Media3 en modo FIT, mantiene la pantalla
/// encendida y superpone un HUD minimalista que se oculta solo a los 4 s.
/// OK alterna el audio (silenciado por defecto) y Atrás vuelve al inicio.
class CameraScreen extends StatefulWidget {
  const CameraScreen({
    super.key,
    required this.state,
    required this.controller,
  });

  final ReceiverState state;
  final CameraController controller;

  @override
  State<CameraScreen> createState() => _CameraScreenState();
}

class _CameraScreenState extends State<CameraScreen> {
  static const _hudDuration = Duration(seconds: 4);

  final _focusNode = FocusNode();
  MethodChannel? _viewChannel;
  Timer? _hudTimer;
  Timer? _clockTimer;
  bool _hudVisible = true;
  late bool _lastMuted;
  String? _lastUrl;

  @override
  void initState() {
    super.initState();
    _lastMuted = widget.state.cameraMuted;
    _lastUrl = widget.state.activeCamera?.playbackUrl;
    widget.state.addListener(_onState);
    _showHud();
    _clockTimer = Timer.periodic(
      const Duration(seconds: 15),
      (_) {
        if (mounted && _hudVisible) setState(() {});
      },
    );
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _focusNode.requestFocus();
    });
  }

  @override
  void dispose() {
    widget.state.removeListener(_onState);
    _hudTimer?.cancel();
    _clockTimer?.cancel();
    _viewChannel?.setMethodCallHandler(null);
    _focusNode.dispose();
    super.dispose();
  }

  void _onState() {
    if (!mounted) return;
    final state = widget.state;
    if (state.cameraMuted != _lastMuted) {
      _lastMuted = state.cameraMuted;
      unawaited(_viewChannel?.invokeMethod('setMuted', {'muted': _lastMuted}));
      _showHud();
    }
    final url = state.activeCamera?.playbackUrl;
    if (url != null && url != _lastUrl) {
      _lastUrl = url;
      unawaited(_viewChannel?.invokeMethod('setUrl', {'url': url}));
    }
  }

  void _onPlatformViewCreated(int viewId) {
    final ch = MethodChannel('proyector/camera_view_$viewId');
    _viewChannel = ch;
    ch.setMethodCallHandler((call) async {
      if (call.method == 'onStatus' && call.arguments is Map) {
        final args = (call.arguments as Map).cast<String, Object?>();
        final status = args['status']?.toString() ?? 'connecting';
        final error = args['error']?.toString();
        widget.state.setCameraPlaybackStatus(status, error: error);
      }
    });
    unawaited(ch.invokeMethod('setMuted', {'muted': widget.state.cameraMuted}));
  }

  void _showHud() {
    if (!_hudVisible && mounted) setState(() => _hudVisible = true);
    _hudTimer?.cancel();
    _hudTimer = Timer(_hudDuration, () {
      if (mounted) setState(() => _hudVisible = false);
    });
  }

  KeyEventResult _onKeyEvent(FocusNode _, KeyEvent event) {
    if (event is! KeyDownEvent) return KeyEventResult.ignored;
    _showHud();
    final key = event.logicalKey;
    if (key == LogicalKeyboardKey.select ||
        key == LogicalKeyboardKey.enter ||
        key == LogicalKeyboardKey.numpadEnter ||
        key == LogicalKeyboardKey.space ||
        key == LogicalKeyboardKey.mediaPlayPause ||
        key == LogicalKeyboardKey.audioVolumeMute) {
      widget.controller.setMuted(!widget.state.cameraMuted);
      return KeyEventResult.handled;
    }
    if (key == LogicalKeyboardKey.escape ||
        key == LogicalKeyboardKey.goBack ||
        key == LogicalKeyboardKey.browserBack) {
      widget.controller.close();
      return KeyEventResult.handled;
    }
    return KeyEventResult.ignored;
  }

  @override
  Widget build(BuildContext context) {
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (_, _) => widget.controller.close(),
      child: Focus(
        focusNode: _focusNode,
        autofocus: true,
        onKeyEvent: _onKeyEvent,
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTap: _showHud,
          child: Scaffold(
            backgroundColor: Colors.black,
            body: ListenableBuilder(
              listenable: widget.state,
              builder: (context, _) {
                final cam = widget.state.activeCamera;
                if (cam == null) {
                  return const SizedBox.shrink();
                }
                final status = widget.state.cameraStatus;
                final error = widget.state.cameraError;
                final muted = widget.state.cameraMuted;
                final isLive = status == 'playing';
                final showBanner =
                    status == 'connecting' ||
                    status == 'reconnecting' ||
                    status == 'error';

                return Stack(
                  fit: StackFit.expand,
                  children: [
                    if (defaultTargetPlatform == TargetPlatform.android)
                      AndroidView(
                        viewType: 'proyector/camera_view',
                        creationParams: <String, Object?>{
                          'url': cam.playbackUrl,
                          'muted': muted,
                        },
                        creationParamsCodec: const StandardMessageCodec(),
                        onPlatformViewCreated: _onPlatformViewCreated,
                      )
                    else
                      Center(
                        child: Text(
                          'Vista de cámara disponible en Android (${cam.name})',
                          style: const TextStyle(color: Colors.white70),
                        ),
                      ),

                    // Aviso discreto mientras conecta o reconecta.
                    if (showBanner)
                      Positioned(
                        left: 0,
                        right: 0,
                        bottom: 56,
                        child: Center(
                          child: _StatusBanner(
                            reconnecting: status == 'reconnecting',
                            error: error,
                            name: cam.name,
                          ),
                        ),
                      ),

                    // HUD minimalista: aparece al abrir o tocar una tecla y se oculta a los 4 s.
                    IgnorePointer(
                      child: AnimatedOpacity(
                        opacity: _hudVisible ? 1 : 0,
                        duration: const Duration(milliseconds: 250),
                        child: Column(
                          mainAxisAlignment: MainAxisAlignment.spaceBetween,
                          children: [
                            _TopHud(
                              name: cam.name,
                              isLive: isLive,
                              status: status,
                              muted: muted,
                            ),
                            Container(
                              width: double.infinity,
                              padding: const EdgeInsets.fromLTRB(32, 24, 32, 18),
                              decoration: const BoxDecoration(
                                gradient: LinearGradient(
                                  begin: Alignment.bottomCenter,
                                  end: Alignment.topCenter,
                                  colors: [Color(0xAA000000), Colors.transparent],
                                ),
                              ),
                              child: const Text(
                                'OK: silenciar / escuchar   ·   Atrás: volver al inicio',
                                textAlign: TextAlign.center,
                                style: TextStyle(
                                  color: Colors.white70,
                                  fontSize: 13,
                                  fontWeight: FontWeight.w500,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ],
                );
              },
            ),
          ),
        ),
      ),
    );
  }
}

class _TopHud extends StatelessWidget {
  const _TopHud({
    required this.name,
    required this.isLive,
    required this.status,
    required this.muted,
  });

  final String name;
  final bool isLive;
  final String status;
  final bool muted;

  @override
  Widget build(BuildContext context) {
    final now = DateTime.now();
    final hhmm =
        '${now.hour.toString().padLeft(2, '0')}:${now.minute.toString().padLeft(2, '0')}';
    final badgeLabel = isLive
        ? 'EN VIVO'
        : status == 'reconnecting'
        ? 'RECONECTANDO'
        : 'CONECTANDO';
    final dotColor = isLive ? const Color(0xFFFF4D4F) : const Color(0xFFFFC107);

    return Container(
      padding: const EdgeInsets.fromLTRB(32, 22, 32, 28),
      decoration: const BoxDecoration(
        gradient: LinearGradient(
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
          colors: [Color(0xCC000000), Colors.transparent],
        ),
      ),
      child: Row(
        children: [
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
            decoration: BoxDecoration(
              color: Colors.black54,
              borderRadius: BorderRadius.circular(99),
              border: Border.all(color: Colors.white24),
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Container(
                  width: 8,
                  height: 8,
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    color: dotColor,
                  ),
                ),
                const SizedBox(width: 7),
                Text(
                  badgeLabel,
                  style: const TextStyle(
                    color: Colors.white,
                    fontSize: 12,
                    fontWeight: FontWeight.w700,
                    letterSpacing: 0.8,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(width: 14),
          Expanded(
            child: Text(
              name,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(
                color: Colors.white,
                fontSize: 22,
                fontWeight: FontWeight.w700,
                shadows: [Shadow(color: Colors.black87, blurRadius: 6)],
              ),
            ),
          ),
          const SizedBox(width: 16),
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
            decoration: BoxDecoration(
              color: Colors.black54,
              borderRadius: BorderRadius.circular(99),
              border: Border.all(color: Colors.white24),
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(
                  muted ? Icons.volume_off_rounded : Icons.volume_up_rounded,
                  size: 18,
                  color: muted ? Colors.white70 : const Color(0xFF63D18F),
                ),
                const SizedBox(width: 6),
                Text(
                  muted ? 'Silenciada' : 'Con audio',
                  style: const TextStyle(
                    color: Colors.white,
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(width: 16),
          Text(
            hhmm,
            style: const TextStyle(
              color: Colors.white,
              fontSize: 20,
              fontWeight: FontWeight.w700,
              fontFeatures: [FontFeature.tabularFigures()],
              shadows: [Shadow(color: Colors.black87, blurRadius: 6)],
            ),
          ),
        ],
      ),
    );
  }
}

class _StatusBanner extends StatelessWidget {
  const _StatusBanner({
    required this.reconnecting,
    required this.error,
    required this.name,
  });

  final bool reconnecting;
  final String? error;
  final String name;

  @override
  Widget build(BuildContext context) {
    final text = reconnecting
        ? (error != null && error!.isNotEmpty
              ? '$error · Reconectando…'
              : 'Reconectando con $name…')
        : 'Conectando con $name…';
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 10),
      decoration: BoxDecoration(
        color: const Color(0xCC121218),
        borderRadius: BorderRadius.circular(99),
        border: Border.all(color: Colors.white24),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          const SizedBox(
            width: 16,
            height: 16,
            child: CircularProgressIndicator(
              strokeWidth: 2.2,
              color: Colors.white,
            ),
          ),
          const SizedBox(width: 12),
          Text(
            text,
            style: const TextStyle(
              color: Colors.white,
              fontSize: 15,
              fontWeight: FontWeight.w600,
            ),
          ),
        ],
      ),
    );
  }
}
