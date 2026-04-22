from typing import Any, Dict, List, Optional


RESOURCE_TYPES_BY_PROVIDER = {
    "service": ["service", "terminal", "copilot_session"],
    "network": ["network", "terminal", "copilot_session"],
    "package": ["packages", "terminal", "copilot_session"],
    "logs": ["logs", "terminal", "copilot_session"],
    "filesystem": ["files", "terminal", "copilot_session"],
    "command": ["terminal", "copilot_session"],
    "generic": ["terminal", "copilot_session"],
}


class ProviderRegistry:
    def __init__(self, capability_bindings: List[Dict[str, Any]]):
        self._providers = self._build(capability_bindings)

    def list_providers(self) -> List[Dict[str, Any]]:
        return [dict(provider) for provider in self._providers]

    def get_provider(self, provider_name: str) -> Optional[Dict[str, Any]]:
        for provider in self._providers:
            if provider["provider"] == provider_name:
                return dict(provider)
        return None

    def _build(self, capability_bindings: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        grouped: Dict[str, Dict[str, Any]] = {}
        for binding in capability_bindings:
            provider_name = str(binding.get("provider", "generic"))
            provider = grouped.setdefault(
                provider_name,
                {
                    "provider": provider_name,
                    "resource_types": RESOURCE_TYPES_BY_PROVIDER.get(
                        provider_name, ["terminal", "copilot_session"]
                    ),
                    "capabilities": [],
                    "needs_approval_capabilities": [],
                },
            )
            capability = str(binding.get("capability", ""))
            provider["capabilities"].append(capability)
            if binding.get("needs_approval"):
                provider["needs_approval_capabilities"].append(capability)

        providers = list(grouped.values())
        providers.sort(key=lambda item: item["provider"])
        return providers
