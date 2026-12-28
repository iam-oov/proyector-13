import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:proyector/camera.dart';
import 'package:proyector/identity.dart';
import 'package:proyector/server.dart';
import 'package:proyector/state.dart';
import 'package:shelf/shelf.dart';

void main() {
  group('parseRtspInput', () {
    test('extracts embedded credentials and strips them from stored url', () {
      final parsed = parseRtspInput(
        url: 'rtsp://admin:p%40ss%3A123@192.168.68.40:554/stream1',
      );
      expect(parsed.url, 'rtsp://192.168.68.40:554/stream1');
      expect(parsed.user, 'admin');
      expect(parsed.password, 'p@ss:123');
    });

    test('explicit user/password take precedence over embedded creds', () {
      final parsed = parseRtspInput(
        url: 'rtsp://old:oldpass@192.168.68.40:554/h264',
        user: 'nuevo',
        password: 'secret',
      );
      expect(parsed.url, 'rtsp://192.168.68.40:554/h264');
      expect(parsed.user, 'nuevo');
      expect(parsed.password, 'secret');
    });

    test('rejects non-RTSP schemes and missing host', () {
      expect(() => parseRtspInput(url: ''), throwsFormatException);
      expect(
        () => parseRtspInput(url: 'http://192.168.1.50/stream'),
        throwsFormatException,
      );
      expect(() => parseRtspInput(url: 'rtsp:///stream1'), throwsFormatException);
    });
  });

  group('IpCamera', () {
    test('toPublicJson omits password while playbackUrl encodes credentials', () {
      const cam = IpCamera(
        id: 'cam-1',
        name: 'Entrada',
        url: 'rtsp://192.168.68.50:554/stream1',
        user: 'admin',
        password: 'a@b:c#1',
      );
      final pub = cam.toPublicJson();
      expect(pub.containsKey('password'), isFalse);
      expect(pub['hasPassword'], isTrue);
      expect(pub['url'], 'rtsp://192.168.68.50:554/stream1');
      expect(
        cam.playbackUrl,
        'rtsp://admin:a%40b%3Ac%231@192.168.68.50:554/stream1',
      );
      expect(
        Uri.decodeComponent(Uri.parse(cam.playbackUrl).userInfo),
        'admin:a@b:c#1',
      );
    });
  });

  group('CameraController & persistence', () {
    late Directory tmpDir;
    late ReceiverState state;
    late CameraStore store;
    late CameraController controller;
    var broughtToFront = 0;

    setUp(() async {
      tmpDir = await Directory.systemTemp.createTemp('proyector_cam_test_');
      state = ReceiverState(ReceiverIdentity.ephemeral());
      store = CameraStore(File('${tmpDir.path}/cameras.json'));
      broughtToFront = 0;
      controller = CameraController(
        state,
        store,
        bringToFrontFn: () async {
          broughtToFront++;
        },
      );
      await controller.init();
    });

    tearDown(() async {
      await tmpDir.delete(recursive: true);
    });

    test('saves, preserves password on blank edit, clears on clearPassword', () async {
      await controller.saveCamera(
        name: 'Entrada',
        url: 'rtsp://192.168.68.50:554/stream1',
        user: 'tapo',
        password: 'secret!',
      );
      expect(state.cameras, hasLength(1));
      expect(state.cameras.first.password, 'secret!');

      // Reloading from disk restores credentials intact.
      final reloaded = await store.load();
      expect(reloaded, hasLength(1));
      expect(reloaded.first.password, 'secret!');

      // Editing name without password keeps the stored password.
      await controller.saveCamera(
        id: 'cam-1',
        name: 'Patio',
        url: 'rtsp://192.168.68.50:554/stream2',
        user: 'tapo',
        password: '',
      );
      expect(state.cameras.first.name, 'Patio');
      expect(state.cameras.first.password, 'secret!');

      // Explicit clearPassword wipes it.
      await controller.saveCamera(
        id: 'cam-1',
        name: 'Patio',
        url: 'rtsp://192.168.68.50:554/stream2',
        user: 'tapo',
        clearPassword: true,
      );
      expect(state.cameras.first.password, isEmpty);
      expect(state.cameras.first.hasPassword, isFalse);
    });

    test('open defaults to muted, brings to front, and delete closes open camera', () async {
      expect(() => controller.open(), throwsStateError);

      await controller.saveCamera(
        name: 'Cochera',
        url: 'rtsp://192.168.68.51:554/stream1',
      );
      await controller.open();
      expect(state.panel, ReceiverPanel.camera);
      expect(state.cameraOpen, isTrue);
      expect(state.cameraMuted, isTrue);
      expect(broughtToFront, 1);

      controller.setMuted(false);
      expect(state.cameraMuted, isFalse);

      // Re-opening while already open without specifying muted keeps unmuted.
      await controller.open();
      expect(state.cameraMuted, isFalse);

      // Deleting the active camera returns to home and resets mute.
      await controller.deleteCamera('cam-1');
      expect(state.cameras, isEmpty);
      expect(state.panel, ReceiverPanel.home);
      expect(state.cameraOpen, isFalse);
      expect(state.cameraMuted, isTrue);
    });
  });

  group('ReceiverServer camera endpoints', () {
    late Directory tmpDir;
    late ReceiverState state;
    late CameraController controller;
    late ReceiverServer server;
    late String authHeader;

    setUp(() async {
      tmpDir = await Directory.systemTemp.createTemp('proyector_srv_test_');
      final id = ReceiverIdentity.ephemeral();
      authHeader = 'Bearer ${id.token}';
      state = ReceiverState(id);
      controller = CameraController(
        state,
        CameraStore(File('${tmpDir.path}/cameras.json')),
        bringToFrontFn: () async {},
      );
      await controller.init();
      server = ReceiverServer(state, port: 0, camera: controller);
      server.buildHandler();
    });

    tearDown(() async {
      await tmpDir.delete(recursive: true);
    });

    Future<({int status, Map<String, dynamic> body})> call(
      String method,
      String path, {
      Map<String, Object?>? json,
      bool auth = true,
    }) async {
      final req = Request(
        method,
        Uri.parse('http://localhost$path'),
        headers: {
          if (auth) 'authorization': authHeader,
          if (json != null) 'content-type': 'application/json',
        },
        body: json == null ? null : jsonEncode(json),
      );
      final res = await server.handler!(req);
      final data = jsonDecode(await res.readAsString()) as Map<String, dynamic>;
      return (status: res.statusCode, body: data);
    }

    test('requires auth for /cameras and /camera, never leaks password', () async {
      final unauth = await call('GET', '/cameras', auth: false);
      expect(unauth.status, 401);

      final h0 = await call('GET', '/health', auth: false);
      expect(h0.status, 200);
      expect((h0.body['camera'] as Map)['configured'], isFalse);

      final saved = await call('POST', '/cameras', json: {
        'name': 'Entrada',
        'url': 'rtsp://admin:supersecret@192.168.68.90:554/stream1',
      });
      expect(saved.status, 200);
      final cams = saved.body['cameras'] as List;
      expect(cams, hasLength(1));
      final cam = cams.first as Map<String, dynamic>;
      expect(cam['name'], 'Entrada');
      expect(cam['url'], 'rtsp://192.168.68.90:554/stream1');
      expect(cam['user'], 'admin');
      expect(cam['hasPassword'], isTrue);
      expect(cam.containsKey('password'), isFalse);

      final opened = await call('POST', '/camera', json: {'open': true});
      expect(opened.status, 200);
      expect(opened.body['open'], isTrue);
      expect(opened.body['muted'], isTrue);

      final unmuted = await call('POST', '/camera', json: {'muted': false});
      expect(unmuted.status, 200);
      expect(unmuted.body['muted'], isFalse);

      final h1 = await call('GET', '/health', auth: false);
      final hc = h1.body['camera'] as Map<String, dynamic>;
      expect(hc['configured'], isTrue);
      expect(hc['open'], isTrue);
      expect(hc['name'], 'Entrada');
      expect(hc['muted'], isFalse);

      final closed = await call('POST', '/camera', json: {'open': false});
      expect(closed.status, 200);
      expect(closed.body['open'], isFalse);
    });
  });
}
