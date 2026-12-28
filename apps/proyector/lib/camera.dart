import 'dart:convert';
import 'dart:io';

import 'identity.dart';
import 'player.dart';
import 'state.dart';

/// Una cámara IP RTSP en la red local.
///
/// La URL guardada en [url] nunca lleva credenciales embebidas; [user] y
/// [password] se almacenan por separado en `cameras.json` y [password] nunca
/// sale en [toPublicJson].
class IpCamera {
  const IpCamera({
    required this.id,
    required this.name,
    required this.url,
    this.user = '',
    this.password = '',
  });

  final String id;
  final String name;
  final String url;
  final String user;
  final String password;

  bool get hasPassword => password.isNotEmpty;

  /// URL completa con credenciales codificadas para ExoPlayer (solo en memoria).
  String get playbackUrl {
    final uri = Uri.parse(url);
    if (user.isEmpty && password.isEmpty) return uri.toString();
    final info = password.isEmpty
        ? Uri.encodeComponent(user)
        : '${Uri.encodeComponent(user)}:${Uri.encodeComponent(password)}';
    return uri.replace(userInfo: info).toString();
  }

  /// Representación segura para `GET /cameras` y la PWA (sin contraseña).
  Map<String, Object?> toPublicJson() => {
    'id': id,
    'name': name,
    'url': url,
    'user': user,
    'hasPassword': hasPassword,
  };

  /// Representación completa solo para disco local (`cameras.json`).
  Map<String, Object?> toStorageJson() => {
    'id': id,
    'name': name,
    'url': url,
    'user': user,
    'password': password,
  };

  factory IpCamera.fromJson(Map<String, dynamic> j) {
    final rawUrl = j['url']?.toString() ?? '';
    final parsed = parseRtspInput(
      url: rawUrl,
      user: j['user']?.toString() ?? '',
      password: j['password']?.toString() ?? '',
    );
    final rawName = j['name']?.toString().trim() ?? '';
    final rawId = j['id']?.toString().trim() ?? '';
    return IpCamera(
      id: rawId.isEmpty ? 'cam-1' : rawId,
      name: rawName.isEmpty ? 'Cámara' : rawName.substring(0, rawName.length.clamp(0, 40)),
      url: parsed.url,
      user: parsed.user,
      password: parsed.password,
    );
  }
}

/// Valida una URL RTSP y separa credenciales embebidas (`rtsp://user:pass@ip/...`)
/// para que la URL guardada y expuesta por GET quede limpia.
({String url, String user, String password}) parseRtspInput({
  required String url,
  String user = '',
  String password = '',
}) {
  final raw = url.trim();
  if (raw.isEmpty) {
    throw const FormatException('Falta la URL RTSP de la cámara');
  }
  final uri = Uri.tryParse(raw);
  if (uri == null ||
      (uri.scheme != 'rtsp' && uri.scheme != 'rtsps') ||
      uri.host.isEmpty) {
    throw const FormatException(
      'La URL debe empezar con rtsp:// e incluir la IP o host de la cámara',
    );
  }
  var outUser = user.trim();
  var outPassword = password;
  if (uri.userInfo.isNotEmpty) {
    final colon = uri.userInfo.indexOf(':');
    final embUser = colon < 0
        ? _tryDecode(uri.userInfo)
        : _tryDecode(uri.userInfo.substring(0, colon));
    final embPass = colon < 0 ? '' : _tryDecode(uri.userInfo.substring(colon + 1));
    if (outUser.isEmpty) outUser = embUser;
    if (outPassword.isEmpty) outPassword = embPass;
  }
  final clean = uri.replace(userInfo: '').toString();
  return (url: clean, user: outUser, password: outPassword);
}

String _tryDecode(String value) {
  try {
    return Uri.decodeComponent(value);
  } catch (_) {
    return value;
  }
}

/// Persiste la lista de cámaras en `cameras.json` (escritura atómica).
class CameraStore {
  CameraStore(this._file);

  final File? _file;

  static Future<CameraStore> open() async {
    final dir = await appFilesDir();
    return CameraStore(dir == null ? null : File('$dir/cameras.json'));
  }

  Future<List<IpCamera>> load() async {
    final f = _file;
    if (f == null || !await f.exists()) return [];
    try {
      final j = jsonDecode(await f.readAsString()) as Map<String, dynamic>;
      final list = <IpCamera>[];
      for (final item in (j['cameras'] as List?) ?? const []) {
        if (item is Map) {
          try {
            list.add(IpCamera.fromJson(item.cast<String, dynamic>()));
          } catch (_) {
            // Entrada inválida: se omite sin perder las demás.
          }
        }
      }
      return list;
    } catch (_) {
      return [];
    }
  }

  Future<void> save(List<IpCamera> cameras) async {
    final f = _file;
    if (f == null) return;
    final tmp = File('${f.path}.tmp');
    await tmp.writeAsString(
      jsonEncode({
        'cameras': [for (final c in cameras) c.toStorageJson()],
      }),
      flush: true,
    );
    await tmp.rename(f.path);
  }
}

/// Controlador de cámaras IP: configuración local, apertura/cierre y estado.
class CameraController {
  CameraController(
    this.state,
    this.store, {
    Future<void> Function()? bringToFrontFn,
  }) : _bringToFront = bringToFrontFn ?? bringToFront;

  final ReceiverState state;
  final CameraStore store;
  final Future<void> Function() _bringToFront;

  Future<void> init() async {
    state.setCameras(await store.load());
  }

  /// Crea o actualiza una cámara. Si [password] viene null o vacío (sin
  /// [clearPassword]), conserva la contraseña ya guardada en esa cámara.
  Future<IpCamera> saveCamera({
    String? id,
    required String name,
    required String url,
    String user = '',
    String? password,
    bool clearPassword = false,
  }) async {
    final cleanName = name.trim();
    final trimmedName = cleanName.isEmpty
        ? 'Cámara'
        : cleanName.substring(0, cleanName.length.clamp(0, 40));

    final targetId = (id != null && id.trim().isNotEmpty)
        ? id.trim()
        : (state.cameras.isNotEmpty ? state.cameras.first.id : 'cam-1');
    final existing = state.cameras
        .where((c) => c.id == targetId)
        .firstOrNull;

    final parsed = parseRtspInput(
      url: url,
      user: user,
      password: password ?? '',
    );

    final finalPassword = clearPassword
        ? ''
        : (parsed.password.isNotEmpty
              ? parsed.password
              : (existing?.password ?? ''));

    final saved = IpCamera(
      id: targetId,
      name: trimmedName,
      url: parsed.url,
      user: parsed.user,
      password: finalPassword,
    );

    final next = [
      for (final c in state.cameras)
        if (c.id == targetId) saved else c,
      if (existing == null) saved,
    ];
    await store.save(next);
    state.setCameras(next);
    state.add('📷  Cámara guardada: ${saved.name}');
    return saved;
  }

  Future<void> deleteCamera([String? id]) async {
    final targetId = (id != null && id.trim().isNotEmpty)
        ? id.trim()
        : state.primaryCamera?.id;
    if (targetId == null) return;
    final next = [
      for (final c in state.cameras)
        if (c.id != targetId) c,
    ];
    await store.save(next);
    if (state.cameraOpen && state.activeCameraId == targetId) {
      state.closeCamera();
    }
    state.setCameras(next);
    state.add('📷  Cámara eliminada');
  }

  /// Abre la cámara en pantalla completa sin pausar YouTube.
  Future<void> open({String? id, bool? muted}) async {
    final cam = (id != null && id.trim().isNotEmpty)
        ? state.cameras.where((c) => c.id == id.trim()).firstOrNull
        : state.primaryCamera;
    if (cam == null) {
      throw StateError('No hay ninguna cámara configurada');
    }
    final alreadyOpen = state.cameraOpen && state.activeCameraId == cam.id;
    state.openCamera(cam.id, muted: muted ?? (alreadyOpen ? state.cameraMuted : true));
    await _bringToFront();
    if (!alreadyOpen) state.add('📷  Abriendo ${cam.name}');
  }

  void close() {
    if (!state.cameraOpen) return;
    state.closeCamera();
  }

  void setMuted(bool muted) {
    state.setCameraMuted(muted);
  }

  Map<String, Object?> publicSnapshot() => {
    'cameras': [for (final c in state.cameras) c.toPublicJson()],
    'open': state.cameraOpen,
    'activeId': state.cameraOpen ? state.activeCameraId : null,
    'muted': state.cameraMuted,
    'status': state.cameraStatus,
    'error': state.cameraError,
  };

  Map<String, Object?> healthSummary() {
    final cam = state.activeCamera ?? state.primaryCamera;
    return {
      'configured': state.cameras.isNotEmpty,
      'open': state.cameraOpen,
      'id': cam?.id,
      'name': cam?.name,
      'muted': state.cameraMuted,
      'status': state.cameraStatus,
    };
  }
}
