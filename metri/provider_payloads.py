"""Provider envelope adjustments; never rewrite recorded conversation content."""
import copy
import hashlib
import json


def prepare_openrouter_payload(payload):
    """OpenRouter OutputMessage requires a string ID, unlike nullable SDK replay.

    Keep roles, content, tool arguments/results and existing IDs unchanged.
    The generated IDs identify replay items, not original provider objects.
    """
    result = copy.deepcopy(payload)
    changes = []
    if "tool_choice" in result and result["tool_choice"] is None:
        del result["tool_choice"]
        changes.append({"path": "tool_choice", "change": "omit_null_optional_field",
                        "reason": "OpenRouter accepts an omitted tool choice, not null"})
    if isinstance(result.get("input"), list):
        for index, item in enumerate(result["input"]):
            if (isinstance(item, dict) and item.get("type") == "message"
                    and item.get("role") == "assistant" and item.get("id") is None):
                material = json.dumps([index, item], sort_keys=True, ensure_ascii=False)
                item["id"] = "msg_metri_replay_" + hashlib.sha256(material.encode()).hexdigest()[:24]
                changes.append({"path": f"input[{index}].id", "change": "assign_replay_id",
                                "reason": "OpenRouter assistant OutputMessage requires a string ID"})
    return result, changes
