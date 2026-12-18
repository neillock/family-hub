#!/usr/bin/env python3
"""Self-contained TP-Link Tapo & Kasa smart-home CLI helper using python-kasa.

Reads credentials strictly from environment variables (TAPO_USERNAME, TAPO_PASSWORD).
Never accepts credentials via argv and never logs or prints credentials.
Strictly validates all target hosts as RFC1918 private LAN IPv4 addresses.
Outputs a single JSON object to stdout on every invocation.
"""

from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import os
import sys
from typing import Any

# Silence noisy third-party loggers so stdout stays pure JSON.
logging.disable(logging.CRITICAL)

RFC1918_NETWORKS = (
    ipaddress.IPv4Network("10.0.0.0/8"),
    ipaddress.IPv4Network("172.16.0.0/12"),
    ipaddress.IPv4Network("192.168.0.0/16"),
)

MAX_ALL_OFF_TARGETS = 64
ALL_OFF_CONCURRENCY = 8

ALLOWED_LIGHT_KEYS = frozenset({"brightness", "color_temp", "colorTemp", "hue", "saturation"})


class ValidationError(ValueError):
    """Raised for invalid CLI arguments, host IPs, or payload bounds."""


def is_private_lan_ipv4(host: Any) -> bool:
    """Return True iff host is a canonical RFC1918 private LAN IPv4 address."""
    if not isinstance(host, str) or not host or host != host.strip():
        return False
    try:
        addr = ipaddress.IPv4Address(host)
    except (ipaddress.AddressValueError, ValueError):
        return False

    # Enforce strict canonical dotted-quad notation (rejects leading zeros etc.).
    if str(addr) != host:
        return False

    if (
        addr.is_loopback
        or addr.is_link_local
        or addr.is_multicast
        or addr.is_unspecified
        or addr.is_reserved
    ):
        return False

    return any(addr in net for net in RFC1918_NETWORKS)


def validate_private_lan_ipv4(host: Any) -> str:
    """Validate and return a private LAN IPv4 address or raise ValidationError."""
    if not is_private_lan_ipv4(host):
        raise ValidationError("Invalid IP address: must be a private LAN IPv4 address")
    return host


def parse_target_host(target: Any) -> tuple[str, int | None]:
    """Validate and split '<private_ipv4>' or '<private_ipv4>:<child_index 0..15>'."""
    if not isinstance(target, str) or not target or target != target.strip():
        raise ValidationError("Invalid IP address: must be a private LAN IPv4 address")
    if ":" in target:
        parts = target.split(":")
        if len(parts) != 2 or not parts[1].isdigit():
            raise ValidationError("Invalid target: expected private IPv4 or IPv4:childIndex")
        host_part = validate_private_lan_ipv4(parts[0])
        child_idx = int(parts[1])
        if child_idx < 0 or child_idx > 15 or str(child_idx) != parts[1]:
            raise ValidationError("Invalid child index: must be between 0 and 15")
        return host_part, child_idx
    return validate_private_lan_ipv4(target), None


def is_valid_target(target: Any) -> bool:
    try:
        parse_target_host(target)
        return True
    except ValidationError:
        return False


def parse_timeout(raw: str | None, default: int = 5, min_sec: int = 1, max_sec: int = 15) -> int:
    """Parse and clamp discovery timeout seconds."""
    if raw is None or raw == "":
        return default
    try:
        value = int(float(raw))
    except (TypeError, ValueError) as exc:
        raise ValidationError("Discovery timeout must be a number") from exc
    return max(min_sec, min(max_sec, value))


def parse_extra_hosts(raw: str | None) -> list[str]:
    """Parse comma-separated private LAN IPv4 hosts from TAPO_EXTRA_HOSTS."""
    if not raw or not isinstance(raw, str):
        return []
    seen: set[str] = set()
    hosts: list[str] = []
    for part in raw.split(","):
        candidate = part.strip()
        if candidate and is_private_lan_ipv4(candidate) and candidate not in seen:
            seen.add(candidate)
            hosts.append(candidate)
            if len(hosts) >= MAX_ALL_OFF_TARGETS:
                break
    return hosts


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def parse_light_payload(raw_json: str) -> dict[str, int]:
    """Parse and strictly validate JSON payload for the light subcommand."""
    try:
        data = json.loads(raw_json)
    except json.JSONDecodeError as exc:
        raise ValidationError("Invalid JSON payload for light command") from exc

    if not isinstance(data, dict):
        raise ValidationError("Light payload must be a JSON object")

    unknown_keys = set(data.keys()) - ALLOWED_LIGHT_KEYS
    if unknown_keys:
        raise ValidationError(f"Unsupported light parameter(s): {', '.join(sorted(unknown_keys))}")

    if "color_temp" in data and "colorTemp" in data:
        raise ValidationError("Specify only one of color_temp or colorTemp")

    parsed: dict[str, int] = {}

    if "brightness" in data and data["brightness"] is not None:
        val = data["brightness"]
        if not _is_strict_int(val) or val < 0 or val > 100:
            raise ValidationError("brightness must be an integer between 0 and 100")
        parsed["brightness"] = val

    color_temp_key = "color_temp" if "color_temp" in data else ("colorTemp" if "colorTemp" in data else None)
    if color_temp_key is not None and data[color_temp_key] is not None:
        val = data[color_temp_key]
        if not _is_strict_int(val) or val < 2500 or val > 9000:
            raise ValidationError("color_temp must be an integer between 2500 and 9000")
        parsed["color_temp"] = val

    if "hue" in data and data["hue"] is not None:
        val = data["hue"]
        if not _is_strict_int(val) or val < 0 or val > 360:
            raise ValidationError("hue must be an integer between 0 and 360")
        parsed["hue"] = val

    if "saturation" in data and data["saturation"] is not None:
        val = data["saturation"]
        if not _is_strict_int(val) or val < 0 or val > 100:
            raise ValidationError("saturation must be an integer between 0 and 100")
        parsed["saturation"] = val

    if not parsed:
        raise ValidationError("At least one light parameter (brightness, color_temp, hue, saturation) is required")

    return parsed


def sanitize_error_message(message: str) -> str:
    """Ensure credentials from environment never appear in any error message."""
    clean = str(message or "Unknown device error").strip()
    for env_key in ("TAPO_PASSWORD", "TAPO_USERNAME"):
        secret = os.environ.get(env_key, "")
        if secret and len(secret) >= 2 and secret in clean:
            clean = clean.replace(secret, "[redacted]")
    if len(clean) > 400:
        clean = clean[:397] + "..."
    return clean


def _get_credentials(CredentialsCls: Any) -> Any:
    username = os.environ.get("TAPO_USERNAME", "").strip()
    password = os.environ.get("TAPO_PASSWORD", "")
    if username and password:
        return CredentialsCls(username, password)
    return None


def _extract_device_type(dev: Any) -> str:
    raw_type = getattr(dev, "device_type", None)
    if raw_type is None:
        return "unknown"
    val = getattr(raw_type, "value", None)
    if isinstance(val, str) and val.strip():
        return val.strip().lower()
    name = getattr(raw_type, "name", None)
    if isinstance(name, str) and name.strip():
        return name.strip().lower()
    return str(raw_type).strip().lower() or "unknown"


def _extract_hsv(hsv_obj: Any) -> dict[str, int] | None:
    if hsv_obj is None:
        return None
    if hasattr(hsv_obj, "hue") and hasattr(hsv_obj, "saturation") and hasattr(hsv_obj, "value"):
        return {
            "hue": int(hsv_obj.hue),
            "saturation": int(hsv_obj.saturation),
            "value": int(hsv_obj.value),
        }
    if isinstance(hsv_obj, (tuple, list)) and len(hsv_obj) >= 3:
        return {
            "hue": int(hsv_obj[0]),
            "saturation": int(hsv_obj[1]),
            "value": int(hsv_obj[2]),
        }
    return None


def serialize_device(dev: Any, ModuleCls: Any = None, *, host_override: str | None = None, model_override: str | None = None) -> dict[str, Any]:
    """Serialize a python-kasa Device (or child outlet) into a JSON-friendly dict."""
    modules = getattr(dev, "modules", None) or {}
    light_mod = modules.get(ModuleCls.Light) if ModuleCls is not None else None

    supports_brightness = bool(
        getattr(light_mod, "is_dimmable", False)
        if light_mod is not None
        else getattr(dev, "is_dimmable", False)
    )
    supports_color = bool(
        getattr(light_mod, "is_color", False)
        if light_mod is not None
        else getattr(dev, "is_color", False)
    )
    supports_color_temp = bool(
        getattr(light_mod, "is_variable_color_temp", False)
        if light_mod is not None
        else getattr(dev, "is_variable_color_temp", False)
    )

    light_info: dict[str, Any] | None = None
    if light_mod is not None and (supports_brightness or supports_color or supports_color_temp):
        temp_range = None
        raw_range = getattr(light_mod, "valid_temperature_range", None)
        if raw_range is not None:
            min_k = getattr(raw_range, "min", None)
            max_k = getattr(raw_range, "max", None)
            if isinstance(min_k, int) and isinstance(max_k, int):
                temp_range = [min_k, max_k]
            elif isinstance(raw_range, (tuple, list)) and len(raw_range) >= 2:
                temp_range = [int(raw_range[0]), int(raw_range[1])]

        brightness_val = getattr(light_mod, "brightness", None) if supports_brightness else None
        color_temp_val = getattr(light_mod, "color_temp", None) if supports_color_temp else None
        hsv_val = _extract_hsv(getattr(light_mod, "hsv", None)) if supports_color else None

        light_info = {
            "brightness": int(brightness_val) if isinstance(brightness_val, (int, float)) else None,
            "color_temp": int(color_temp_val) if isinstance(color_temp_val, (int, float)) else None,
            "color_temp_range": temp_range,
            "hsv": hsv_val,
        }

    raw_alias = getattr(dev, "alias", None)
    alias = raw_alias.strip() if isinstance(raw_alias, str) and raw_alias.strip() else None
    raw_model = model_override if model_override is not None else getattr(dev, "model", None)
    model = raw_model.strip() if isinstance(raw_model, str) and raw_model.strip() else ""

    return {
        "host": host_override if host_override is not None else str(getattr(dev, "host", "")),
        "alias": alias,
        "model": model,
        "is_on": bool(getattr(dev, "is_on", False)),
        "device_type": _extract_device_type(dev),
        "supports_brightness": supports_brightness,
        "supports_color": supports_color,
        "supports_color_temp": supports_color_temp,
        "light": light_info,
    }


def serialize_device_or_children(dev: Any, ModuleCls: Any = None) -> list[dict[str, Any]]:
    """Expand multi-outlet strips / hubs into individual controllable child entries."""
    children = getattr(dev, "children", None) or []
    base_host = str(getattr(dev, "host", ""))
    base_model = str(getattr(dev, "model", "") or "").strip()
    if children:
        out: list[dict[str, Any]] = []
        for idx, child in enumerate(children[:16]):
            child_model = str(getattr(child, "model", "") or base_model).strip()
            label_model = f"{child_model} #{idx + 1}" if child_model else f"Plug #{idx + 1}"
            out.append(
                serialize_device(
                    child,
                    ModuleCls,
                    host_override=f"{base_host}:{idx}",
                    model_override=label_model,
                )
            )
        return out
    return [serialize_device(dev, ModuleCls)]


async def _safe_disconnect(dev: Any) -> None:
    if dev is None:
        return
    disconnect = getattr(dev, "disconnect", None)
    if callable(disconnect):
        try:
            await disconnect()
        except Exception:
            pass


async def _load_and_serialize(dev: Any, ModuleCls: Any) -> list[dict[str, Any]]:
    try:
        await dev.update()
        return serialize_device_or_children(dev, ModuleCls)
    finally:
        await _safe_disconnect(dev)


async def _probe_single_host(
    host: str,
    DiscoverCls: Any,
    ModuleCls: Any,
    creds: Any,
    discovery_timeout: int,
) -> list[dict[str, Any]] | None:
    dev = None
    try:
        dev = await DiscoverCls.discover_single(
            host,
            credentials=creds,
            discovery_timeout=discovery_timeout,
        )
        await dev.update()
        return serialize_device_or_children(dev, ModuleCls)
    except Exception:
        return None
    finally:
        await _safe_disconnect(dev)


async def cmd_discover(args: list[str], CredentialsCls: Any, DiscoverCls: Any, ModuleCls: Any) -> dict[str, Any]:
    timeout_sec = parse_timeout(args[0] if args else None, default=5, min_sec=1, max_sec=15)
    creds = _get_credentials(CredentialsCls)

    unsupported_by_host: dict[str, dict[str, Any]] = {}

    async def handle_unsupported(exc: Any) -> None:
        host = str(getattr(exc, "host", "") or "").strip()
        if not is_private_lan_ipv4(host):
            return
        dr = getattr(exc, "discovery_result", None)
        model = ""
        dev_type = "unknown"
        encrypt_type = ""
        if isinstance(dr, dict):
            model = str(dr.get("device_model") or "").strip()
            dev_type = str(dr.get("device_type") or "unknown").strip().lower()
            schm = dr.get("mgt_encrypt_schm")
            if isinstance(schm, dict):
                encrypt_type = str(schm.get("encrypt_type") or "").strip()
        elif dr is not None:
            model = str(getattr(dr, "device_model", "") or "").strip()
            dev_type = str(getattr(dr, "device_type", "unknown") or "unknown").strip().lower()
        unsupported_by_host[host] = {
            "host": host,
            "model": model or "Tapo Device",
            "device_type": dev_type,
            "reason": encrypt_type or type(exc).__name__,
        }

    try:
        found = await DiscoverCls.discover(
            discovery_timeout=timeout_sec,
            credentials=creds,
            on_unsupported=handle_unsupported,
        )
    except TypeError:
        found = await DiscoverCls.discover(timeout=timeout_sec, credentials=creds)

    devices_by_host: dict[str, dict[str, Any]] = {}
    seen_physical_hosts: set[str] = set()

    if found:
        tasks = [
            _load_and_serialize(dev, ModuleCls)
            for host, dev in found.items()
            if is_private_lan_ipv4(str(host))
        ]
        # Ensure any non-private discovered device is still disconnected cleanly.
        non_private_devs = [
            dev for host, dev in found.items() if not is_private_lan_ipv4(str(host))
        ]
        if non_private_devs:
            await asyncio.gather(*(_safe_disconnect(d) for d in non_private_devs), return_exceptions=True)

        results = await asyncio.gather(*tasks, return_exceptions=True)
        for item_list in results:
            if isinstance(item_list, list):
                for item in item_list:
                    if isinstance(item, dict) and is_valid_target(item.get("host")):
                        devices_by_host[item["host"]] = item
                        seen_physical_hosts.add(item["host"].split(":")[0])

    extra_hosts = [
        h for h in parse_extra_hosts(os.environ.get("TAPO_EXTRA_HOSTS", ""))
        if h not in seen_physical_hosts and h not in unsupported_by_host
    ]
    if extra_hosts:
        probe_timeout = min(timeout_sec, 5)
        extra_results = await asyncio.gather(
            *(
                _probe_single_host(host, DiscoverCls, ModuleCls, creds, probe_timeout)
                for host in extra_hosts
            ),
            return_exceptions=True,
        )
        for item_list in extra_results:
            if isinstance(item_list, list):
                for item in item_list:
                    if isinstance(item, dict) and is_valid_target(item.get("host")):
                        devices_by_host[item["host"]] = item

    devices = sorted(
        devices_by_host.values(),
        key=lambda d: ((d.get("alias") or "").lower(), d.get("host") or ""),
    )
    unsupported = sorted(
        unsupported_by_host.values(),
        key=lambda d: ((d.get("model") or "").lower(), d.get("host") or ""),
    )
    return {"ok": True, "devices": devices, "unsupported": unsupported}


async def cmd_device_action(
    action: str,
    host: str,
    CredentialsCls: Any,
    DiscoverCls: Any,
    ModuleCls: Any,
    light_payload: dict[str, int] | None = None,
) -> dict[str, Any]:
    validated_host, child_idx = parse_target_host(host)
    creds = _get_credentials(CredentialsCls)
    dev = None
    try:
        dev = await DiscoverCls.discover_single(validated_host, credentials=creds)
        await dev.update()

        target_dev = dev
        host_override = None
        model_override = None
        if child_idx is not None:
            children = getattr(dev, "children", None) or []
            if child_idx >= len(children):
                raise ValidationError(f"Outlet index {child_idx} not found on device")
            target_dev = children[child_idx]
            host_override = f"{validated_host}:{child_idx}"
            base_model = str(getattr(target_dev, "model", "") or getattr(dev, "model", "") or "").strip()
            model_override = f"{base_model} #{child_idx + 1}" if base_model else f"Plug #{child_idx + 1}"

        if action == "status":
            pass
        elif action == "on":
            await target_dev.turn_on()
            await dev.update()
        elif action == "off":
            await target_dev.turn_off()
            await dev.update()
        elif action == "toggle":
            if target_dev.is_on:
                await target_dev.turn_off()
            else:
                await target_dev.turn_on()
            await dev.update()
        elif action == "light":
            if not light_payload:
                raise ValidationError("Light payload is required")
            modules = getattr(target_dev, "modules", None) or {}
            light_mod = modules.get(ModuleCls.Light)
            if light_mod is None:
                raise ValidationError("Device does not support light controls")

            applied_brightness_via_hsv = False

            if "hue" in light_payload or "saturation" in light_payload:
                if not getattr(light_mod, "is_color", False):
                    raise ValidationError("Device does not support color control")
                current_hsv = _extract_hsv(getattr(light_mod, "hsv", None)) or {
                    "hue": 0,
                    "saturation": 0,
                    "value": 100,
                }
                hue = light_payload.get("hue", current_hsv["hue"])
                sat = light_payload.get("saturation", current_hsv["saturation"])
                if "brightness" in light_payload and light_payload["brightness"] > 0:
                    val = light_payload["brightness"]
                    applied_brightness_via_hsv = True
                else:
                    val = current_hsv["value"] or 100
                await light_mod.set_hsv(hue, sat, val)

            if "color_temp" in light_payload:
                if not getattr(light_mod, "is_variable_color_temp", False):
                    raise ValidationError("Device does not support color temperature control")
                target_temp = light_payload["color_temp"]
                raw_range = getattr(light_mod, "valid_temperature_range", None)
                if raw_range is not None:
                    min_k = getattr(raw_range, "min", None)
                    max_k = getattr(raw_range, "max", None)
                    if isinstance(min_k, int) and isinstance(max_k, int):
                        target_temp = max(min_k, min(max_k, target_temp))
                await light_mod.set_color_temp(target_temp)

            if "brightness" in light_payload:
                if not getattr(light_mod, "is_dimmable", False):
                    raise ValidationError("Device does not support brightness control")
                target_brightness = light_payload["brightness"]
                if target_brightness == 0:
                    await target_dev.turn_off()
                elif not applied_brightness_via_hsv:
                    await light_mod.set_brightness(target_brightness)

            await dev.update()
        else:
            raise ValidationError(f"Unknown action: {action}")

        if child_idx is not None:
            children = getattr(dev, "children", None) or []
            target_dev = children[child_idx]

        return {
            "ok": True,
            "device": serialize_device(
                target_dev,
                ModuleCls,
                host_override=host_override,
                model_override=model_override,
            ),
        }
    finally:
        await _safe_disconnect(dev)


async def cmd_all_off(
    hosts: list[str],
    CredentialsCls: Any,
    DiscoverCls: Any,
    ModuleCls: Any,
) -> dict[str, Any]:
    if not hosts:
        raise ValidationError("all-off requires at least one private LAN IPv4 address")
    if len(hosts) > MAX_ALL_OFF_TARGETS:
        raise ValidationError(f"Too many hosts (max {MAX_ALL_OFF_TARGETS})")

    unique_hosts: list[str] = []
    seen: set[str] = set()
    for raw_host in hosts:
        parse_target_host(raw_host)
        if raw_host not in seen:
            seen.add(raw_host)
            unique_hosts.append(raw_host)

    semaphore = asyncio.Semaphore(ALL_OFF_CONCURRENCY)

    async def turn_off_one(target_host: str) -> dict[str, Any]:
        async with semaphore:
            try:
                res = await cmd_device_action("off", target_host, CredentialsCls, DiscoverCls, ModuleCls)
                return {"host": target_host, "ok": True, "device": res["device"]}
            except Exception as exc:
                return {
                    "host": target_host,
                    "ok": False,
                    "error": sanitize_error_message(str(exc)),
                }

    results = await asyncio.gather(*(turn_off_one(h) for h in unique_hosts))
    return {"ok": True, "results": list(results)}


async def cmd_status_all(
    hosts: list[str],
    CredentialsCls: Any,
    DiscoverCls: Any,
    ModuleCls: Any,
) -> dict[str, Any]:
    if not hosts:
        raise ValidationError("status-all requires at least one private LAN IPv4 address")
    if len(hosts) > MAX_ALL_OFF_TARGETS:
        raise ValidationError(f"Too many hosts (max {MAX_ALL_OFF_TARGETS})")

    creds = _get_credentials(CredentialsCls)
    unique_base_hosts: list[str] = []
    seen: set[str] = set()
    for raw_host in hosts:
        base_ip, _ = parse_target_host(raw_host)
        if base_ip not in seen:
            seen.add(base_ip)
            unique_base_hosts.append(base_ip)

    semaphore = asyncio.Semaphore(10)

    async def probe_one(base_ip: str) -> list[dict[str, Any]] | None:
        async with semaphore:
            return await _probe_single_host(base_ip, DiscoverCls, ModuleCls, creds, 3)

    results = await asyncio.gather(*(probe_one(ip) for ip in unique_base_hosts), return_exceptions=True)
    devices_by_host: dict[str, dict[str, Any]] = {}
    for item_list in results:
        if isinstance(item_list, list):
            for item in item_list:
                if isinstance(item, dict) and is_valid_target(item.get("host")):
                    devices_by_host[item["host"]] = item

    devices = sorted(
        devices_by_host.values(),
        key=lambda d: ((d.get("alias") or "").lower(), d.get("host") or ""),
    )
    return {"ok": True, "devices": devices}


async def run_cli(argv: list[str]) -> dict[str, Any]:
    """Validate CLI args first, then dispatch to python-kasa handlers."""
    if not argv:
        raise ValidationError("Missing subcommand (discover, status, status-all, on, off, toggle, light, all-off)")

    subcommand = argv[0]
    rest = argv[1:]

    # Validate arguments strictly BEFORE importing or contacting any network device.
    validated_light_payload: dict[str, int] | None = None
    if subcommand == "discover":
        if len(rest) > 1:
            raise ValidationError("discover accepts at most one timeout argument")
        parse_timeout(rest[0] if rest else None)
    elif subcommand in ("status", "on", "off", "toggle"):
        if len(rest) != 1:
            raise ValidationError(f"{subcommand} requires exactly one <ip> argument")
        parse_target_host(rest[0])
    elif subcommand == "light":
        if len(rest) != 2:
            raise ValidationError("light requires <ip> and <json_payload> arguments")
        parse_target_host(rest[0])
        validated_light_payload = parse_light_payload(rest[1])
    elif subcommand in ("all-off", "status-all"):
        if not rest:
            raise ValidationError(f"{subcommand} requires at least one <ip> argument")
        if len(rest) > MAX_ALL_OFF_TARGETS:
            raise ValidationError(f"Too many hosts (max {MAX_ALL_OFF_TARGETS})")
        for h in rest:
            parse_target_host(h)
    else:
        raise ValidationError(f"Unknown subcommand: {subcommand}")

    try:
        from kasa import Credentials, Discover, Module
    except ImportError as exc:
        raise RuntimeError("python-kasa is not installed in the active Python environment") from exc

    if subcommand == "discover":
        return await cmd_discover(rest, Credentials, Discover, Module)
    if subcommand in ("status", "on", "off", "toggle"):
        return await cmd_device_action(subcommand, rest[0], Credentials, Discover, Module)
    if subcommand == "light":
        return await cmd_device_action(
            "light",
            rest[0],
            Credentials,
            Discover,
            Module,
            light_payload=validated_light_payload,
        )
    if subcommand == "all-off":
        return await cmd_all_off(rest, Credentials, Discover, Module)
    if subcommand == "status-all":
        return await cmd_status_all(rest, Credentials, Discover, Module)

    raise ValidationError(f"Unknown subcommand: {subcommand}")


def main() -> int:
    try:
        output = asyncio.run(run_cli(sys.argv[1:]))
        sys.stdout.write(json.dumps(output, separators=(",", ":")) + "\n")
        sys.stdout.flush()
        return 0
    except ValidationError as exc:
        err = {"ok": False, "code": "VALIDATION_ERROR", "error": sanitize_error_message(str(exc))}
        sys.stdout.write(json.dumps(err, separators=(",", ":")) + "\n")
        sys.stdout.flush()
        return 1
    except Exception as exc:
        err = {"ok": False, "error": sanitize_error_message(str(exc))}
        sys.stdout.write(json.dumps(err, separators=(",", ":")) + "\n")
        sys.stdout.flush()
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
