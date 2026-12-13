import '../../../core/constants/app_constants.dart';
import '../../../core/network/dio_client.dart';

/// A hint grant an admin saved for this device on the server: the balance the
/// installed app switches to, once per [setAt].
class HintGrantSave {
  const HintGrantSave({required this.hints, required this.setAt});

  final int hints;

  /// Names this save (when it was made); each save is applied once.
  final String setAt;
}

/// Calls the backend hint-grant endpoints, keyed by the stable `x-device-id`
/// header (set by [DioClient]):
///
/// - the install grant: this device's STARTING hint balance on (re)install, so
///   reinstalling on the same device doesn't re-grant the free hints — unless
///   the device is in the manual "Hint Grants" allowlist;
/// - a grant an admin saved for this device, which the installed app applies to
///   its balance once and then acknowledges.
class HintGrantApi {
  HintGrantApi(this._client);

  final DioClient _client;

  /// POST /api/hints/claim → the starting hint balance for this install.
  /// Throws on a network/parse error; callers fall back to a local default.
  Future<int> claim() async {
    final resp = await _client.postJson(AppConstants.hintsClaimPath);
    final body = resp.data;
    if (body is Map && body['success'] == true && body['data'] is Map) {
      final hints = (body['data'] as Map)['hints'];
      if (hints is num) return hints.toInt();
    }
    throw const FormatException('Unexpected install-grant response.');
  }

  /// GET /api/hints/grant → the grant save waiting for this device, or `null`.
  /// Throws on a network/parse error; callers just ask again later.
  Future<HintGrantSave?> waitingGrant() async {
    final resp = await _client.getJson(AppConstants.hintsGrantPath);
    final body = resp.data;
    if (body is Map && body['success'] == true && body['data'] is Map) {
      final grant = (body['data'] as Map)['grant'];
      if (grant == null) return null;
      if (grant is Map) {
        final hints = grant['hints'];
        final setAt = grant['setAt'];
        if (hints is num && hints >= 0 && setAt is String && setAt.isNotEmpty) {
          return HintGrantSave(hints: hints.toInt(), setAt: setAt);
        }
      }
    }
    throw const FormatException('Unexpected hint-grant response.');
  }

  /// POST /api/hints/grant/ack: this device applied the save [setAt].
  Future<void> acknowledge(String setAt) async {
    await _client.postJson(
      AppConstants.hintsGrantAckPath,
      data: {'setAt': setAt},
    );
  }
}
