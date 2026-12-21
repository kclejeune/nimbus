// Package fanout runs independent batches of work under a concurrency bound.
package fanout

import (
	"context"
	"sync"
)

// Batches splits n items into consecutive [start, end) ranges of at most size
// items and calls fn on each with at most limit calls in flight, returning the
// results in batch order. A single batch runs inline. The first error cancels
// the context handed to the remaining calls and is returned; a parent context
// canceled mid-run returns its error.
func Batches[T any](
	ctx context.Context,
	n, size, limit int,
	fn func(ctx context.Context, start, end int) (T, error),
) ([]T, error) {
	if n <= 0 {
		return nil, nil
	}
	numBatches := (n + size - 1) / size
	if numBatches == 1 {
		res, err := fn(ctx, 0, n)
		if err != nil {
			return nil, err
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		return []T{res}, nil
	}

	bctx, cancel := context.WithCancel(ctx)
	defer cancel()
	results := make([]T, numBatches)
	var (
		wg       sync.WaitGroup
		once     sync.Once
		firstErr error
	)
	sem := make(chan struct{}, limit)
loop:
	for i := range numBatches {
		select {
		case sem <- struct{}{}:
		case <-bctx.Done():
			break loop
		}
		start := i * size
		end := min(start+size, n)
		wg.Go(func() {
			defer func() { <-sem }()
			res, err := fn(bctx, start, end)
			if err != nil {
				once.Do(func() {
					firstErr = err
					cancel()
				})
				return
			}
			results[i] = res
		})
	}
	wg.Wait()
	if firstErr != nil {
		return nil, firstErr
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return results, nil
}
