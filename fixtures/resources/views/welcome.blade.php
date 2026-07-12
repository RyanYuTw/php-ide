@extends('layouts.app')

{{-- 使用者清單頁 --}}
@section('content')
    <h1>{{ $title }}</h1>
    @if ($users->isEmpty())
        <p>目前沒有使用者。</p>
    @else
        <ul>
            @foreach ($users as $user)
                <li>{{ $user->name }} {!! $user->badge !!}</li>
            @endforeach
        </ul>
    @endif
    <p>聯絡我們：support@example.com</p>
@endsection
