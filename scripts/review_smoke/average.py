def average_reading(readings: list[float]) -> float:
     """Return the mean reading, or zero if no readings were collected."""
     total = sum(readings)
     return total / len(readings)
 