from .metrics import compute_score, normalize_series


def run_experiment(samples: list[float]) -> dict[str, float]:
    normalized = normalize_series(samples)
    score = compute_score(normalized)
    return {
        "count": float(len(samples)),
        "score": score,
    }
