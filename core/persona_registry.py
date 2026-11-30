"""Compatibility names for clients of the former persona registry."""
from .agent_registry import Staff, next_version, valid_persona_id, valid_version

__all__ = ["Personas", "next_version", "valid_persona_id", "valid_version"]


class Personas(Staff):
    def get(self, pid, version=None, *, full=False):
        return super().get(pid, full=full, version=version)

    def create(self, fields):
        src = fields.get("from") or {}
        return super().create({"enabled": False, "copy_from": src.get("id"),
                               "copy_from_version": src.get("version"), **fields})
