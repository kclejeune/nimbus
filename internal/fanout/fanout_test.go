package fanout

import (
	"context"
	"errors"
	"slices"
	"sync/atomic"
	"testing"
)

func TestBatchesOrderAndBounds(t *testing.T) {
	var inFlight, peak atomic.Int32
	got, err := Batches(
		context.Background(),
		10,
		3,
		2,
		func(_ context.Context, start, end int) ([2]int, error) {
			cur := inFlight.Add(1)
			defer inFlight.Add(-1)
			for {
				old := peak.Load()
				if cur <= old || peak.CompareAndSwap(old, cur) {
					break
				}
			}
			return [2]int{start, end}, nil
		},
	)
	if err != nil {
		t.Fatal(err)
	}
	want := [][2]int{{0, 3}, {3, 6}, {6, 9}, {9, 10}}
	if !slices.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	if peak.Load() > 2 {
		t.Fatalf("peak concurrency %d exceeds limit 2", peak.Load())
	}
}

func TestBatchesEmptyAndSingle(t *testing.T) {
	got, err := Batches(
		context.Background(),
		0,
		3,
		2,
		func(context.Context, int, int) (int, error) {
			t.Fatal("fn called for empty input")
			return 0, nil
		},
	)
	if err != nil || got != nil {
		t.Fatalf("empty: got %v, %v", got, err)
	}
	got, err = Batches(
		context.Background(),
		3,
		3,
		2,
		func(_ context.Context, start, end int) (int, error) { return end - start, nil },
	)
	if err != nil || !slices.Equal(got, []int{3}) {
		t.Fatalf("single: got %v, %v", got, err)
	}
}

func TestBatchesFirstErrorCancelsRest(t *testing.T) {
	boom := errors.New("boom")
	_, err := Batches(
		context.Background(),
		100,
		1,
		1,
		func(ctx context.Context, start, _ int) (int, error) {
			if start == 1 {
				return 0, boom
			}
			if start > 1 && ctx.Err() == nil {
				t.Errorf("batch %d started after an earlier batch failed", start)
			}
			return 0, nil
		},
	)
	if !errors.Is(err, boom) {
		t.Fatalf("got %v, want %v", err, boom)
	}
}
