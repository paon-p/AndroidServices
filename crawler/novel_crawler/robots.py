import re
from dataclasses import dataclass
from urllib.parse import quote, urlsplit

_UNRESERVED = frozenset(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
)
_PERCENT_ESCAPE = re.compile(r"%([0-9a-fA-F]{2})")


def _normalize(path: str) -> str:
    def normalize_escape(match: re.Match[str]) -> str:
        char = chr(int(match[1], 16))
        return char if char in _UNRESERVED else match[0].upper()

    encoded = quote(path, safe="/:?[]@!$&'()*+,;=%")
    return _PERCENT_ESCAPE.sub(normalize_escape, encoded)


@dataclass(frozen=True)
class Rule:
    pattern: str
    allow: bool

    def matches(self, target: str) -> bool:
        anchored = self.pattern.endswith("$")
        pattern = self.pattern.removesuffix("$")
        prefix, *rest = pattern.split("*")
        if not target.startswith(prefix):
            return False
        if not rest:
            return not anchored or target == prefix

        # Search literal segments in order without regex backtracking.
        remainder = target[len(prefix):]
        if anchored:
            suffix = rest.pop()
            if not remainder.endswith(suffix):
                return False
            remainder = remainder[:len(remainder) - len(suffix)]
        position = 0
        for segment in rest:
            position = remainder.find(segment, position)
            if position == -1:
                return False
            position += len(segment)
        return True


class RobotsPolicy:
    def __init__(self, text: str, product: str):
        groups: list[tuple[list[str], list[Rule]]] = []
        agents: list[str] = []
        rules: list[Rule] = []
        seen_directive = False
        for line in text.splitlines():
            key, _, value = line.partition("#")[0].partition(":")
            key, value = key.strip().lower(), value.strip()
            if key == "user-agent" and value:
                if seen_directive:
                    groups.append((agents, rules))
                    agents, rules, seen_directive = [], [], False
                agents.append(value.lower())
            elif key in {"allow", "disallow"} and agents:
                seen_directive = True
                if value.startswith("/"):
                    rules.append(Rule(_normalize(value), key == "allow"))
        if agents:
            groups.append((agents, rules))

        product = product.lower()
        selected = [rules for agents, rules in groups if product in agents]
        if not selected:
            selected = [rules for agents, rules in groups if "*" in agents]
        self._rules = [rule for rules in selected for rule in rules]

    def allows(self, url: str) -> bool:
        parts = urlsplit(url)
        target = _normalize(parts.path or "/")
        if parts.query:
            target += "?" + _normalize(parts.query)
        match = max(
            (rule for rule in self._rules if rule.matches(target)),
            key=lambda rule: (len(rule.pattern), rule.allow),
            default=None,
        )
        return match is None or match.allow
