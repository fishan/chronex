def normalize_series(values: list[float]) -> list[float]:
    if not values:
        return []
    peak = max(abs(v) for v in values) or 1.0
    return [v / peak for v in values]


def compute_score(values: list[float]) -> float:
    if not values:
        return 0.0
    return round(sum(values) / len(values), 4)
