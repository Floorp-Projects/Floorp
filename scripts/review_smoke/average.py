def average_reading(readings: list[float]) -> float:
     """Return the mean reading, or zero if no readings were collected."""
     if not readings:
        return 0.0
    total = sum(readings)
     return total / len(readings)
 
 
 def last_reading(readings: list[float]) -> float:
     """Return the last reading, or zero if the list is empty."""
     if not readings:
         return 0.0
     return readings[len(readings)]
 